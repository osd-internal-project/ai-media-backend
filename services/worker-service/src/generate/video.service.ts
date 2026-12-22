import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { DelayedError, Job, Queue, UnrecoverableError } from 'bullmq';
import { Logger, Injectable } from '@nestjs/common';
import {
  GalleryRepository,
  LogRepository,
  MasterdataModelTypeRepository,
  MAX_CONCURRENT_TASKS_PER_TYPE,
  QUEUE_NAME_VDO,
  RefImageRepository,
  RequestVideoGenerateDto,
  StorageUrlService,
  TosService,
  VIDEO_JOB_FINALIZE,
  VIDEO_JOB_POLL_CHECK,
  VIDEO_JOB_SWEEP,
  LIVE_JOB_STATES,
  VIDEO_INFLIGHT_KEY,
  VIDEO_INFLIGHT_DATA_KEY,
  VideoInflightData,
  BYTEPLUS_TERMINAL_STATUSES,
  buildByteplusVideoCallbackUrl,
  addActiveSpanLinks,
  injectTraceContext,
  TRACE_CARRIER_KEY,
  TraceCarrier,
  TraceJob,
} from '@ai-media/share';
import { Span } from 'nestjs-otel';
import { InjectRedis } from '@nestjs-modules/ioredis';
import { Redis } from 'ioredis';
import { OnWorkerEvent } from '@nestjs/bullmq';
import axios from 'axios';
import * as https from 'https';
import { GenerateHelperService, GenerateStep } from './generate-helper.service';
import { VideoStorageService } from './video-storage.service';
import {
  AssetStepError,
  ByteplusAssetService,
  TaskAssets,
} from './byteplus-asset.service';
import { acquireVideoSlot, releaseVideoSlot, slotLimit } from './video-slot';
import { userFacingMessage } from './user-facing-error';

/** ctx ของงานที่ส่งแล้ว — finalize ต้องใช้ แต่ callback ส่งมาแค่ taskId */
const VIDEO_CTX_TTL_SEC = 24 * 60 * 60;
/** poll สำรองห่าง ๆ เผื่อ callback ไม่มา */
const VIDEO_POLL_INTERVAL_MS = 2 * 60 * 1000;
/** เท่ากับ timeout ของ loop polling เดิม */
const VIDEO_POLL_TIMEOUT_MS = 20 * 60 * 1000;
/** sweeper รอบละ 10 นาที — กวาดงานที่เข้าคิวเกิน 30 นาทีแล้วไม่มีใครปิด */
const VIDEO_SWEEP_EVERY_MS = 10 * 60 * 1000;
const VIDEO_SWEEP_STALE_MS = 30 * 60 * 1000;
/** slot เต็ม / provider ตอบ 429 → หน่วง job ไว้ในคิวแล้วลองใหม่ จนรอรวมเกิน VIDEO_QUEUE_MAX_WAIT_MS ค่อย fail */
const VIDEO_SLOT_RETRY_MS = 15 * 1000;
const VIDEO_BUSY_RETRY_MS = 30 * 1000;
const VIDEO_QUEUE_MAX_WAIT_MS = 20 * 60 * 1000;
const TRANSIENT_ASSET_KINDS: AssetStepError['kind'][] = ['network', 'rate'];

/** provider รับงานไม่ไหวชั่วคราว (slot ของเราเต็ม หรือโดน rate/concurrency limit) — รอแล้วส่งใหม่ได้ */
class ProviderBusyError extends Error {
  constructor(message: string, readonly retryMs: number) {
    super(message);
  }
}
const BUSY_MESSAGE =
  /HTTP 429|too many requests|rate ?limit|concurren\w* ?limit|throttl|ServerOverloaded|RequestBurstTooFast/i;
export const isProviderBusy = (status: number | undefined, message: string) =>
  status === 429 || BUSY_MESSAGE.test(message);

const videoCtxKey = (taskId: string) => `video-ctx:${taskId}`;
const videoFinalKey = (taskId: string) => `video-final:${taskId}`;
const isTerminal = (status: string) =>
  (BYTEPLUS_TERMINAL_STATUSES as readonly string[]).includes(status);
/**
 * LLM gateway ห่อ error ของ provider เป็น string เช่น `Video generation task HTTP 400: {"error":{"message":"…"}}`
 * — ดึง `error.message` ข้างในออกมา (แกะซ้ำเผื่อห่อหลายชั้น) · แกะไม่ได้คืน text เดิม
 */
export const unwrapProviderMessage = (text: string): string => {
  const start = text.indexOf('{');
  if (start === -1) return text;
  let inner: { error?: { message?: unknown }; message?: unknown };
  try {
    inner = JSON.parse(text.slice(start));
  } catch {
    // ไม่ใช่ JSON (เช่นข้อความมีปีกกาเฉย ๆ) — ใช้ข้อความเดิม
    return text;
  }
  const message = inner?.error?.message ?? inner?.message;
  return typeof message === 'string' && message.trim()
    ? unwrapProviderMessage(message)
    : text;
};
/** ข้อความ error จริงจาก Ark (`{ status: 'failed', error: { code, message } }`) — ไม่มีก็บอกแค่ status */
const providerError = (
  result: ProviderVideoResult,
): { code: string | null; message: string } => {
  const error = (
    result.data as { error?: { code?: unknown; message?: unknown } }
  )?.error;
  const message =
    typeof error?.message === 'string' && error.message.trim()
      ? unwrapProviderMessage(error.message)
      : `provider task ${result.status}`;
  return { code: typeof error?.code === 'string' ? error.code : null, message };
};
/** prefix ทุก log ของงานเดียวกัน — `grep <taskId>` แล้วเห็นทั้ง flow submit → callback/poll → จบ */
const tag = (taskId: string) => `[video][${taskId}]`;
const providerRenderMs = ({ created_at, updated_at }: BytepluseResponse) =>
  Number.isFinite(created_at) && Number.isFinite(updated_at)
    ? (updated_at - created_at) * 1000
    : undefined;

/**
 * MiniMax-H3 (Huawei MaaS) ตอบคนละรูปกับ BytePlus — แปลงให้เป็นรูปเดียวกันก่อนส่งต่อ ส่วน BytePlus ผ่านได้โดยไม่เปลี่ยน
 * - `response_format: "task"` (default ของ Huawei) ห่อทุกอย่างไว้ใต้ `task` → แกะออก (`flat` ไม่มี wrapper)
 * - `task_id` → `id`, `content.result_url` → `content.video_url`
 * - `usage` เป็นวินาที ไม่มี token → `total_tokens` = วินาทีที่ Huawei คิดเงิน (output_seconds + input_seconds)
 *   เพื่อให้ getUsedCredit (calculationType USE_TOKEN) ตัดเครดิตตามวินาทีจริง
 *   input_audio_seconds ไม่นับ — หน้าราคาบอกว่าเสียงที่แนบไม่คิดเงิน
 * - ไม่มี `usage` เลย → token 0 → getUsedCredit ตกไปใช้ tokenFormula (คิดจาก body แทน ไม่ crash)
 * ใช้ได้ทั้งตอนยิงตรงไป Huawei และตอนผ่าน LLM gateway ที่ส่งต่อแบบดิบหรือแปลงเป็นแบบ BytePlus แล้ว
 */
export const normalizeProviderVideo = (raw: unknown): any => {
  const wrapped = raw as { task?: unknown } | null | undefined;
  const data: any =
    wrapped?.task && typeof wrapped.task === 'object' ? wrapped.task : raw;
  if (!data || typeof data !== 'object') return data;
  const usage = data.usage ?? {};
  const billedSeconds =
    usage.total_tokens === undefined && typeof usage.output_seconds === 'number'
      ? usage.output_seconds + (Number(usage.input_seconds) || 0)
      : undefined;
  return {
    ...data,
    id: data.id ?? data.task_id,
    content: data.content
      ? {
          ...data.content,
          video_url: data.content.video_url ?? data.content.result_url,
        }
      : data.content,
    usage:
      billedSeconds !== undefined
        ? {
            ...usage,
            total_tokens: billedSeconds,
            completion_tokens: billedSeconds,
          }
        : { total_tokens: 0, completion_tokens: 0, ...usage },
  };
};

/** key ของ Huawei MaaS ตอนยิงตรง (sendConfig.mode = "direct") — env ก่อน ไม่มีใช้ค่านี้ */
const HUAWEI_MAAS_API_KEY_DEFAULT =
  'CHfhSWXkiGWlCQmSyvF2U1O4up2oxnZoC7ipcg2DaUNiqcSFNiasdgHdaWLiBIytJF5iKNMGT6XaZLJpB8UVBA';

/**
 * sendConfig.mode = "direct" → ยิงตรงไปที่ provider ด้วย HUAWEI_MAAS_API_KEY (ไม่ผ่าน LLM gateway)
 * ไม่ตั้ง mode → undefined แล้วใช้ key ของ org จาก gateway ตามเดิม
 */
export const directProviderKey = (
  sendConfig: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined => {
  if (sendConfig?.mode !== 'direct') return undefined;
  const HUAWEI_MAAS_API_KEY =
    env.HUAWEI_MAAS_API_KEY || HUAWEI_MAAS_API_KEY_DEFAULT;
  if (!HUAWEI_MAAS_API_KEY) {
    throw new UnrecoverableError(
      'HUAWEI_MAAS_API_KEY is not set (sendConfig.mode = direct)',
    );
  }
  return HUAWEI_MAAS_API_KEY;
};

/**
 * ระยะ poll-check ของ model — provider ที่ไม่มี callback (MiniMax-H3) ตั้ง `sendConfig.pollEverySec` ให้ถี่ขึ้น
 * ค่าที่ไม่ใช่จำนวนบวกใช้ VIDEO_POLL_INTERVAL_MS เดิม
 */
export const pollEveryMs = (
  sendConfig: Record<string, unknown> | undefined,
) => {
  const sec = Number(sendConfig?.pollEverySec);
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : VIDEO_POLL_INTERVAL_MS;
};

interface VideoTaskContext {
  taskId: string;
  clientId: string;
  body: RequestVideoGenerateDto;
  userId: string;
  statusBaseUrl: string;
  authToken: string;
  videoTaskId: string;
  submittedAt: number;
  /** ระยะ poll-check (ms) จาก sendConfig.pollEverySec — ctx เก่าที่ไม่มีใช้ค่า default */
  pollEveryMs?: number;
  /** seedance2: asset ของรูป reference — ลบตอนงานจบ */
  assets?: TaskAssets | null;
  /** trace ตอน submit — finalize/poll-check ใช้ทำ span link กลับมา */
  _otel?: TraceCarrier;
}

interface ProviderVideoResult {
  status: string;
  data: unknown;
}

interface ProjectMemberCredit {
  usedCreditAllowance: number;
  holdCreditAllowance: number;
}

interface VideoProcessJob {
  taskId: string;
  clientId: string;
  body: RequestVideoGenerateDto;
  userId: string;
  sendApi: string;
  sendConfig: {
    type: string;
    configType: string;
    authorization: string;
    [k: string]: unknown;
  };
  statusBaseUrl: string | null;
}

interface BytepluseResponse {
  id: string;
  model: string;
  status: string;
  content: {
    video_url: string;
  };
  usage: {
    completion_tokens: number;
    total_tokens: number;
  };
  created_at: number;
  updated_at: number;
  seed: number;
  resolution: string;
  ratio: string;
  duration: number;
  framespersecond: number;
  service_tier: string;
  execution_expires_after: number;
  generate_audio: boolean;
  draft: boolean;
}
// บอกว่า Class นี้รับผิดชอบคิวชื่อ 'image-Video-queue'
// concurrency: 5 คือ ทำพร้อมกันได้ 5 งาน (ถ้าเครื่องไหว)
@Injectable()
@Processor(QUEUE_NAME_VDO, { concurrency: MAX_CONCURRENT_TASKS_PER_TYPE })
export class VideoProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessor.name);
  private agent: https.Agent;
  private redisPublisher: Redis;

  constructor(
    @InjectRedis() private readonly redis: Redis,
    private readonly galleryRepo: GalleryRepository,
    private readonly logrepo: LogRepository,
    private readonly refImageRepository: RefImageRepository,
    private readonly tosService: TosService,
    private readonly storageUrl: StorageUrlService,
    private readonly videoStorage: VideoStorageService,
    private readonly generateHelperService: GenerateHelperService,
    private readonly masterModelTypeRepo: MasterdataModelTypeRepository,
    @InjectQueue(QUEUE_NAME_VDO) private readonly videoQueue: Queue,
    private readonly byteplusAsset: ByteplusAssetService,
  ) {
    super();
    this.agent = new https.Agent({
      rejectUnauthorized: false,
    });

    // สร้าง Redis Publisher สำหรับส่ง events ไปยัง Core Service
    this.redisPublisher = new Redis({
      host: process.env.REDIS_HOST,
      port: Number(process.env.REDIS_PORT),
      ...(process.env.REDIS_PASSWORD && {
        password: process.env.REDIS_PASSWORD,
      }),
    });
  }

  @OnWorkerEvent('active')
  onActive(job: Job) {
    this.logger.log(`🟢 Job ${job.id} is now active`);
  }

  @OnWorkerEvent('completed')
  onCompleted(job: Job) {
    this.logger.log(`✅ Job ${job.id} completed`);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job, error: Error) {
    this.logger.error(`❌ Job ${job.id} failed: ${error.message}`);
  }

  @TraceJob()
  async process(job: any, token?: string): Promise<any> {
    if (job.name === VIDEO_JOB_FINALIZE) return this.handleFinalize(job);
    if (job.name === VIDEO_JOB_POLL_CHECK) return this.handlePollCheck(job);
    if (job.name === VIDEO_JOB_SWEEP) return this.handleSweep();
    return this.handleSubmit(job, token);
  }

  /**
   * ส่งงานให้ provider แล้วคืน worker slot ทันที — ผลมาทาง callback (finalize) หรือ poll-check สำรอง
   * job เก่าที่มี `videoTaskId` อยู่แล้ว (retry/stalled) ไม่ส่งซ้ำ แค่ตั้ง poll-check ใหม่
   */
  @Span()
  private async handleSubmit(job: Job, token?: string): Promise<unknown> {
    const {
      taskId,
      clientId,
      body,
      userId,
      statusBaseUrl,
      sendApi,
      sendConfig,
    } = job.data as VideoProcessJob;
    // Per-org LLM gateway key set by the producer (falls back to the model token).
    const authorization: string =
      (job.data as any).authorization ?? sendConfig?.authorization ?? '';

    this.logger.log(
      `${tag(taskId)} 👨‍🍳 submit job=${
        job.id
      } client=${clientId} user=${userId} model=${body?.model} attempt=${
        job.attemptsMade + 1
      }`,
    );
    this.logger.log(`${tag(taskId)} body=${JSON.stringify(body)}`);
    await this.logStep('submit.start', 'INFO', userId, {
      taskId,
      model: body?.model,
      organizationId: body?.organizationId,
      attempt: job.attemptsMade + 1,
      queuedMs: Date.now() - job.timestamp,
    });

    let assets: TaskAssets | null = null;
    try {
      let videoTaskId: string;
      // mode "direct": key ของเราเอง (HUAWEI_MAAS_API_KEY) แทน key ของ org จาก gateway
      let authToken: string = directProviderKey(sendConfig) ?? authorization;
      if ((job.data as any).videoTaskId) {
        videoTaskId = (job.data as any).videoTaskId;
        assets = (job.data as any).assets ?? null;
        this.logger.log(
          `${tag(
            taskId,
          )} resume provider task ${videoTaskId} (retry/stalled) — no resubmit`,
        );
      } else {
        const axiosConfig = {
          headers: {
            'Content-Type': sendConfig.configType,
            Authorization: `Bearer ${authToken}`,
          },
          httpsAgent: this.agent,
        };
        const limit = slotLimit(sendConfig);
        if (!(await acquireVideoSlot(this.redis, body.model, taskId, limit))) {
          throw new ProviderBusyError(
            `${body.model} has ${limit} tasks in flight`,
            VIDEO_SLOT_RETRY_MS,
          );
        }
        const payload = await this.buildPayload(body, sendConfig, taskId);
        // seedance2 ไม่รับรูปคนจริงเป็น URL — แปลงทุกรูปเป็น asset:// ก่อนส่ง
        if (sendConfig?.type === 'seedance2') {
          const assetStart = Date.now();
          assets = await this.byteplusAsset
            .swapImagesToAssets(payload, taskId, (current, total) =>
              this.publishToCore(clientId, 'worker:video-progress', {
                taskId,
                stage: 'preparing',
                current,
                total,
                timestamp: new Date().toISOString(),
                type: 'video',
                projectId: body.projectId,
              }),
            )
            .catch(async (error: Error) => {
              await this.logStep('asset.failed', 'WARN', userId, {
                taskId,
                model: body.model,
                ms: Date.now() - assetStart,
                ...(error instanceof AssetStepError && {
                  kind: error.kind,
                  providerCode: error.code,
                  providerDetail: error.detail,
                }),
              });
              if (!(error instanceof AssetStepError)) throw error;
              // our network / BytePlus rate limit — wait in the queue like a busy provider
              if (TRANSIENT_ASSET_KINDS.includes(error.kind)) {
                throw new ProviderBusyError(error.message, VIDEO_BUSY_RETRY_MS);
              }
              // image/auth problem: a BullMQ retry would only fail the task again
              error.name = 'UnrecoverableError';
              throw error;
            });
          await this.rememberInflightAssets(taskId, assets);
          await this.logStep('asset.done', 'INFO', userId, {
            taskId,
            model: body.model,
            count: assets?.assetIds.length ?? 0,
            groupId: assets?.groupId,
            ms: Date.now() - assetStart,
          });
        }
        let apiRes: any;
        // header มี Authorization — log แค่ payload
        this.logger.log(
          `${tag(taskId)} → POST ${sendApi} payload=${JSON.stringify(payload)}`,
        );
        const submitStart = Date.now();
        try {
          apiRes = await axios.post(sendApi, payload, axiosConfig);
          this.logger.log(
            `${tag(taskId)} ← provider response=${JSON.stringify(apiRes.data)}`,
          );
          await this.logStep('provider.submitted', 'INFO', userId, {
            taskId,
            model: body.model,
            videoTaskId: normalizeProviderVideo(apiRes.data)?.id,
            ms: Date.now() - submitStart,
          });
          await this.generateHelperService.logAudit(
            userId,
            'CREATE',
            body,
            taskId,
            'GenerateVideo',
          );
        } catch (error: any) {
          // Surface the real API rejection reason. Log the verbose detail
          // (payload + response) server-side for debugging, but throw only the
          // clean message. The outer catch owns all failure reporting.
          const apiStatus = error.response?.status;
          const apiBody = error.response?.data;
          const apiMessage = unwrapProviderMessage(
            String(
              apiBody?.error?.message ?? apiBody?.message ?? error.message,
            ),
          );
          this.logger.error(
            `${tag(
              taskId,
            )} ❌ Video API call failed: API ${apiStatus}: ${apiMessage} | response=${JSON.stringify(
              apiBody,
            )}`,
          );
          await this.logStep('provider.rejected', 'WARN', userId, {
            taskId,
            model: body.model,
            status: apiStatus,
            message: apiMessage,
            ms: Date.now() - submitStart,
          });

          if (isProviderBusy(apiStatus, apiMessage)) {
            throw new ProviderBusyError(apiMessage, VIDEO_BUSY_RETRY_MS);
          }
          throw new UnrecoverableError(apiMessage);
        }

        videoTaskId = normalizeProviderVideo(apiRes.data).id;
        await this.generateHelperService.saveProviderTaskId(
          taskId,
          videoTaskId,
        );
        await this.updateTaskStatus(taskId, { videoTaskId });
        // Persist into the job payload so a BullMQ retry/stalled re-process
        // resumes this provider task instead of submitting a new one.
        await job.updateData({ ...(job.data as any), videoTaskId, assets });
      }

      // บันทึกสิ่งที่ finalize ต้องใช้ — callback ส่งมาแค่ taskId
      const ctx: VideoTaskContext = {
        taskId,
        clientId,
        body,
        userId,
        statusBaseUrl,
        authToken,
        videoTaskId,
        submittedAt: Date.now(),
        pollEveryMs: pollEveryMs(sendConfig),
        assets,
        [TRACE_CARRIER_KEY]: injectTraceContext(),
      };
      await this.redis.set(
        videoCtxKey(taskId),
        JSON.stringify(ctx),
        'EX',
        VIDEO_CTX_TTL_SEC,
      );

      await this.publishToCore(clientId, 'worker:video-started', {
        taskId,
        timestamp: new Date().toISOString(),
        type: 'video',
        projectId: body.projectId,
      });
      await this.updateTaskStatus(taskId, {
        status: 'processing',
        startedAt: new Date().toISOString(),
      });
      // ให้ history หลัง refresh เห็นว่ากำลังสร้าง — in[] กันทับ SUCCESS/FAILED ถ้า callback มาก่อน
      await this.galleryRepo.updateMany({
        where: { taskId, genneratedStatus: { in: ['PENDING', 'QUEUED'] } },
        data: { genneratedStatus: 'PROCESSING' },
      });
      await this.schedulePollCheck(taskId, ctx.pollEveryMs);
      this.logger.log(
        `${tag(
          taskId,
        )} 📨 submitted (provider ${videoTaskId}) — waiting for callback / poll-check every ${
          (ctx.pollEveryMs ?? VIDEO_POLL_INTERVAL_MS) / 1000
        }s`,
      );
      return { submitted: true, taskId, videoTaskId };
    } catch (error) {
      if (error instanceof ProviderBusyError) {
        await releaseVideoSlot(this.redis, taskId);
        await this.byteplusAsset.cleanup(taskId, assets);
        if (Date.now() - job.timestamp < VIDEO_QUEUE_MAX_WAIT_MS) {
          return this.delaySubmit(job, token, error);
        }
        // waited the full window already — fail once, no BullMQ retry
        error.name = 'UnrecoverableError';
      }
      await this.failTask({ taskId, clientId, body, userId }, error as Error);
      await this.clearInflight(taskId);
      await this.byteplusAsset.cleanup(taskId, assets);
      throw error;
    }
  }

  /** job จาก webhook ของ core — เช็คสถานะจริงกับ provider ก่อนปิดงาน (ไม่เชื่อ body ของ callback) */
  @Span()
  private async handleFinalize(job: Job): Promise<unknown> {
    const { taskId } = job.data as { taskId: string };
    this.logger.log(
      `${tag(taskId)} 🔔 callback received (attempt ${job.attemptsMade + 1})`,
    );
    await this.logStep('callback.received', 'INFO', undefined, {
      taskId,
      attempt: job.attemptsMade + 1,
    });
    const ctx = await this.loadCtx(taskId);
    if (!ctx) {
      if (await this.redis.exists(videoFinalKey(taskId))) {
        this.logger.log(`${tag(taskId)} callback: already finalized — skip`);
        return { skipped: 'already finalized' };
      }
      // callback มาก่อน submit บันทึก ctx เสร็จ — ให้ BullMQ retry (attempts/backoff ตั้งที่ core)
      this.logger.warn(`${tag(taskId)} callback: ctx not found yet — retry`);
      throw new Error(`video ctx for ${taskId} not found yet`);
    }
    // callback เป็น trace ใหม่จาก provider — link กลับไป trace ตอน submit
    addActiveSpanLinks(ctx._otel);
    let result: ProviderVideoResult;
    try {
      result = await this.fetchProviderStatus(ctx);
    } catch (error) {
      if (await this.failIfRejected(ctx, error)) return { rejected: true };
      throw error;
    }
    // ตัด "error":null ออก — panel "Error logs" ใน Grafana หาคำว่า error จากข้อความ
    this.logger.log(
      `${tag(taskId)} ← provider GET (callback)=${JSON.stringify(
        result.data,
        (k, v: unknown) => (k === 'error' && v === null ? undefined : v),
      )}`,
    );
    if (!isTerminal(result.status)) {
      this.logger.log(
        `${tag(taskId)} callback: provider status=${
          result.status
        } (not terminal) — ignore`,
      );
      return { pending: result.status };
    }
    this.logger.log(`${tag(taskId)} 🔔 [callback] → ${result.status}`);
    await this.finalizeVideoTask(ctx, result);
    return { finalized: result.status };
  }

  /** สำรองกรณี callback ไม่มา: GET สถานะ 1 ครั้งต่อรอบ จนจบหรือเกินเวลา */
  @Span()
  private async handlePollCheck(job: Job): Promise<unknown> {
    const { taskId } = job.data as { taskId: string };
    if (await this.redis.exists(videoFinalKey(taskId))) {
      return { skipped: 'already finalized' };
    }
    const ctx = await this.loadCtx(taskId);
    if (!ctx) {
      this.logger.warn(
        `${tag(taskId)} poll-check: ctx expired — nothing to do`,
      );
      return { skipped: 'no ctx' };
    }
    addActiveSpanLinks(ctx._otel);
    const elapsedSec = Math.round((Date.now() - ctx.submittedAt) / 1000);
    if (Date.now() - ctx.submittedAt > VIDEO_POLL_TIMEOUT_MS) {
      this.logger.warn(
        `${tag(
          taskId,
        )} ⏱️ poll-check: timed out after ${elapsedSec}s — no callback / no result`,
      );
      await this.failOnce(ctx, new Error('generation timed out'));
      return { timedOut: true };
    }
    let result: ProviderVideoResult;
    try {
      result = await this.fetchProviderStatus(ctx);
    } catch (error) {
      if (await this.failIfRejected(ctx, error)) return { rejected: true };
      // GET ล้มชั่วคราว (network/5xx) — ลองรอบหน้า ไม่ fail งาน
      this.logger.warn(
        `${tag(taskId)} poll-check: status request failed — ${
          (error as Error).message
        }`,
      );
      await this.schedulePollCheck(taskId, ctx.pollEveryMs);
      return { retry: true };
    }
    if (isTerminal(result.status)) {
      this.logger.log(
        `${tag(taskId)} ← provider GET (poll-check)=${JSON.stringify(
          result.data,
        )}`,
      );
      this.logger.log(
        `${tag(taskId)} ⏱️ [poll-check] → ${
          result.status
        } after ${elapsedSec}s (callback did not arrive first)`,
      );
      await this.finalizeVideoTask(ctx, result);
      return { finalized: result.status };
    }
    this.logger.log(
      `${tag(taskId)} ⏱️ poll-check ${elapsedSec}s status=${
        result.status
      } — next check in ${(ctx.pollEveryMs ?? VIDEO_POLL_INTERVAL_MS) / 1000}s`,
    );
    await this.publishToCore(ctx.clientId, 'worker:video-progress', {
      taskId,
      timestamp: new Date().toISOString(),
      type: 'video',
      projectId: ctx.body.projectId,
    });
    await this.schedulePollCheck(taskId, ctx.pollEveryMs);
    return { pending: result.status };
  }

  /**
   * ปิดงานครั้งเดียวต่อ taskId (callback + poll-check อาจมาพร้อมกัน) — กันตัด/คืนเครดิตซ้ำ
   * succeeded → เก็บไฟล์ + ตัดเครดิตจริง · failed/expired/cancelled → fail path (คืนเครดิต)
   */
  @Span()
  private async finalizeVideoTask(
    ctx: VideoTaskContext,
    result: ProviderVideoResult,
  ): Promise<void> {
    const acquired = await this.redis.set(
      videoFinalKey(ctx.taskId),
      '1',
      'EX',
      VIDEO_CTX_TTL_SEC,
      'NX',
    );
    if (acquired === null) {
      this.logger.log(`${tag(ctx.taskId)} already finalized — skip`);
      return;
    }
    try {
      if (result.status === 'succeeded') {
        await this.completeVideoTask(ctx, result.data as BytepluseResponse);
      } else {
        const { code, message } = providerError(result);
        this.logger.warn(
          `${tag(ctx.taskId)} provider ${result.status} code=${code ?? '-'}`,
        );
        // ส่งข้อความจริงของ provider ให้ผู้ใช้ (ไม่ใส่ code ตามที่ตกลง)
        await this.failTask(ctx, new Error(message));
      }
    } catch (error) {
      // เก็บไฟล์/อัปเดต DB ล้มหลังได้ lock แล้ว — ต้องปิดเป็น failed เอง ไม่งั้นค้าง processing
      await this.failTask(ctx, error as Error);
    } finally {
      await this.redis.del(videoCtxKey(ctx.taskId));
      await this.clearInflight(ctx.taskId);
      await this.byteplusAsset.cleanup(ctx.taskId, ctx.assets);
    }
  }

  /** โค้ด success เดิมจาก loop polling — ย้ายมาเรียกจาก finalize */
  @Span()
  private async completeVideoTask(
    ctx: VideoTaskContext,
    data: BytepluseResponse,
  ): Promise<void> {
    const { taskId, clientId, body, userId } = ctx;
    const redisVideoCacheKey = `${body.organizationId}/${body.projectId}/credit_used_${userId}`;
    const { content, usage } = data;
    await this.publishToCore(clientId, 'worker:video-url-success', {
      taskId,
      videoUrl: content.video_url,
      timestamp: new Date().toISOString(),
      type: 'video',
      projectId: body.projectId,
    });
    const result = await this.videoStorage.storeVideoWithThumbnail({
      organizationId: body.organizationId,
      projectId: body.projectId,
      typeGenerate: 'video',
      sourceUrl: content.video_url,
      durationSec: Number(body.duration) || undefined,
    });
    this.logger.log(
      `${tag(taskId)} stored video file=${result.file} thumbnail=${
        result.thumbnail
      }`,
    );

    const log = await this.logrepo.findOne({
      where: { taskId: taskId },
    });
    const modelDto = await this.masterModelTypeRepo.findOne({
      where: { modelType: body.model, isActive: true },
    });
    const realCredit = await this.generateHelperService.getUsedCredit(
      usage.total_tokens,
      body,
      modelDto,
    );
    this.logger.log(
      `${tag(taskId)} credit real=${realCredit.credit} held=${
        log?.usedCredit ?? '-'
      } tokens=${usage.total_tokens}`,
    );
    await this.galleryRepo.updateMany({
      where: { taskId: taskId },
      data: {
        imageUrl: result.file,
        resultUrl: [result.file],
        thumbnailUrl: result.thumbnail,
        genneratedStatus: 'SUCCESS',
        usedCredit: realCredit.credit,
        // denormalize token จริงจาก log ลง gallery (dual-write)
        tokenUsed: usage.total_tokens,
      },
    });

    // ส่งหลังเขียน resultUrl แล้ว + galleryId — ไม่งั้นกด download ทันทีได้ 404
    const gallery = await this.galleryRepo.findOne({ where: { taskId } });
    await this.publishToCore(clientId, 'worker:video-upload-success', {
      taskId,
      galleryId: gallery?.id,
      videoUrl: await this.storageUrl.resolveOutputUrl(
        body.organizationId,
        body.projectId,
        'video',
        result.file,
      ),
      thumbnailUrl: await this.storageUrl.resolveOutputUrl(
        body.organizationId,
        body.projectId,
        'video',
        result.thumbnail,
      ),
      timestamp: new Date().toISOString(),
      type: 'video',
      projectId: body.projectId,
    });

    await this.logrepo.updateMany({
      where: { taskId: taskId },
      data: {
        status: 'success',
        tokenUsed: usage.total_tokens,
        usedCredit: realCredit.credit,
      },
    });

    if (log) {
      const updated = (await this.generateHelperService.updateUsedCreditSuccess(
        taskId,
        userId,
        body.organizationId,
        body.projectId,
        'credit',
        realCredit.credit,
        log.usedCredit,
      )) as ProjectMemberCredit;
      const usedCredit =
        updated.usedCreditAllowance + updated.holdCreditAllowance;
      await this.redis.set(
        redisVideoCacheKey,
        usedCredit.toString(),
        'EX',
        60 * 60,
      );
    }

    await this.updateTaskStatus(taskId, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    await this.publishToCore(clientId, 'worker:video-complete', {
      taskId,
      success: true,
      timestamp: new Date().toISOString(),
      type: 'video',
      projectId: body.projectId,
    });
    this.logger.log(`${tag(taskId)} 🎉 completed`);
    await this.logStep('finalize.success', 'INFO', userId, {
      taskId,
      model: body.model,
      videoTaskId: ctx.videoTaskId,
      totalMs: Date.now() - ctx.submittedAt,
      tokens: usage.total_tokens,
      credit: realCredit.credit,
      // unix seconds from the provider: render time vs. how late the callback arrived (callback.received − updated_at)
      providerCreatedAt: data.created_at,
      providerUpdatedAt: data.updated_at,
      providerRenderMs: providerRenderMs(data),
    });
    await this.generateHelperService.logAudit(
      userId,
      'UPDATE',
      { status: 'success', credit: realCredit.credit, file: result.file },
      taskId,
      'GenerateVideo',
    );
  }

  /** fail path เดิม (เคยอยู่ใน catch ของ process) — สถานะ failed, แจ้ง core, คืนเครดิต, gallery FAILED */
  @Span()
  private async failTask(
    ctx: Pick<VideoTaskContext, 'taskId' | 'clientId' | 'body' | 'userId'>,
    err: Error,
  ): Promise<void> {
    const { taskId, clientId, body, userId } = ctx;
    const redisVideoCacheKey = `${body.organizationId}/${body.projectId}/credit_used_${userId}`;
    this.logger.error(`${tag(taskId)} ❌ failed: ${err.message}`, err.stack);
    await this.generateHelperService.logError(
      'GenerateVideoService',
      userId,
      err.message,
      err.stack ?? '',
      {
        taskId,
        step: 'task.failed',
        model: body.model,
        organizationId: body.organizationId,
        ...(err instanceof AssetStepError && {
          assetKind: err.kind,
          providerCode: err.code,
          providerDetail: err.detail,
        }),
      },
    );

    await this.generateHelperService.logAudit(
      userId,
      'UPDATE',
      { status: 'failed', error: err.message },
      taskId,
      'GenerateVideo',
    );
    await this.updateTaskStatus(taskId, {
      status: 'failed',
      failedAt: new Date().toISOString(),
      error: userFacingMessage(err),
    });
    await this.publishToCore(clientId, 'worker:video-error', {
      taskId,
      error: userFacingMessage(err),
      timestamp: new Date().toISOString(),
      type: 'video',
      projectId: body.projectId,
      message: userFacingMessage(err),
    });
    await this.logrepo.updateMany({
      where: { taskId },
      data: {
        status: 'failed',
      },
    });
    const failedLog = await this.logrepo.findOne({
      where: { taskId },
    });
    const updated = (await this.generateHelperService.updateUsedCreditFail(
      taskId,
      userId,
      body.organizationId,
      body.projectId,
      'credit',
      failedLog.usedCredit,
    )) as ProjectMemberCredit;

    const usedCredit =
      updated.usedCreditAllowance + updated.holdCreditAllowance;
    await this.redis.set(
      redisVideoCacheKey,
      usedCredit.toString(),
      'EX',
      60 * 60,
    );
    await this.galleryRepo.updateMany({
      where: { taskId },
      data: {
        genneratedStatus: 'FAILED',
      },
    });
  }

  /** fail ที่เกิดหลัง submit (timeout / sweeper) — ใช้ lock เดียวกับ finalize กันคืนเครดิตซ้ำ */
  private async failOnce(
    ctx: Pick<VideoTaskContext, 'taskId' | 'clientId' | 'body' | 'userId'> &
      Pick<Partial<VideoTaskContext>, 'assets'>,
    err: Error,
  ): Promise<void> {
    const acquired = await this.redis.set(
      videoFinalKey(ctx.taskId),
      '1',
      'EX',
      VIDEO_CTX_TTL_SEC,
      'NX',
    );
    if (acquired === null) return;
    try {
      await this.failTask(ctx, err);
    } finally {
      await this.redis.del(videoCtxKey(ctx.taskId));
      await this.clearInflight(ctx.taskId);
      await this.byteplusAsset.cleanup(ctx.taskId, ctx.assets);
    }
  }

  private logStep(
    step: GenerateStep,
    severity: 'INFO' | 'WARN' | 'ERROR',
    userId: string | undefined,
    context: { taskId: string } & Record<string, unknown>,
  ): Promise<void> {
    return this.generateHelperService.logStep(
      'GenerateVideoService',
      step,
      severity,
      userId,
      context,
    );
  }

  /** หน่วง submit job ไว้ในคิว (ไม่นับเป็น attempt) — gallery ยัง QUEUED จนกว่าจะส่งได้ */
  private async delaySubmit(
    job: Job,
    token: string | undefined,
    reason: ProviderBusyError,
  ): Promise<never> {
    const { taskId, userId } = job.data as VideoProcessJob;
    this.logger.warn(
      `${tag(taskId)} ⏳ provider busy (${reason.message}) — retry in ${
        reason.retryMs / 1000
      }s`,
    );
    await this.logStep('queue.delayed', 'WARN', userId, {
      taskId,
      reason: reason.message,
      retryMs: reason.retryMs,
      waitedMs: Date.now() - job.timestamp,
    });
    await job.moveToDelayed(Date.now() + reason.retryMs, token);
    throw new DelayedError();
  }

  /** งานจบแล้ว (ทางไหนก็ได้) — เอาออกจากรายการที่ sweeper เฝ้า + คืน slot ของ provider */
  private async clearInflight(taskId: string): Promise<void> {
    await releaseVideoSlot(this.redis, taskId);
    await this.redis
      .multi()
      .zrem(VIDEO_INFLIGHT_KEY, taskId)
      .hdel(VIDEO_INFLIGHT_DATA_KEY, taskId)
      .exec();
  }

  /** ทุก 10 นาที: ปิดงานที่เข้าคิวเกิน 30 นาทีแล้วไม่มีทางไหนจะปิดให้ (FAILED + คืนเครดิต + แจ้ง user) */
  @Span()
  private async handleSweep(): Promise<unknown> {
    const taskIds = await this.redis.zrangebyscore(
      VIDEO_INFLIGHT_KEY,
      '-inf',
      Date.now() - VIDEO_SWEEP_STALE_MS,
    );
    if (taskIds.length === 0) return { checked: 0 };

    const counts = { alive: 0, cleared: 0, failed: 0, error: 0 };
    for (const taskId of taskIds) {
      try {
        counts[await this.sweepOne(taskId)] += 1;
      } catch (error) {
        counts.error += 1;
        this.logger.error(
          `${tag(taskId)} 🧹 sweep failed: ${(error as Error).message}`,
        );
      }
    }
    this.logger.log(
      `🧹 video sweep checked=${taskIds.length} ${JSON.stringify(counts)}`,
    );
    return { checked: taskIds.length, ...counts };
  }

  @Span()
  private async sweepOne(
    taskId: string,
  ): Promise<'alive' | 'cleared' | 'failed'> {
    if (await this.redis.exists(videoFinalKey(taskId))) {
      await this.clearInflight(taskId);
      return 'cleared';
    }
    // submit job ยังรออยู่ในคิว / กำลังวิ่ง — คิวช้า ไม่ใช่งานค้าง
    const job = await this.videoQueue.getJob(taskId);
    const state = job ? await job.getState() : null;
    if (state && LIVE_JOB_STATES.includes(state)) return 'alive';

    // ส่งให้ provider แล้วและ poll-check ยังมีเวลา — ให้ poll-check ปิดเอง
    const ctx = await this.loadCtx(taskId);
    if (
      ctx &&
      Date.now() - ctx.submittedAt <=
        VIDEO_POLL_TIMEOUT_MS + VIDEO_POLL_INTERVAL_MS
    ) {
      return 'alive';
    }

    const raw = await this.redis.hget(VIDEO_INFLIGHT_DATA_KEY, taskId);
    if (!ctx && !raw) {
      this.logger.warn(`${tag(taskId)} 🧹 no ctx / inflight data — drop`);
      await this.clearInflight(taskId);
      return 'cleared';
    }
    const target = ctx ?? this.ctxFromInflight(taskId, raw as string);
    this.logger.warn(
      `${tag(taskId)} 🧹 stale (job state=${state ?? 'missing'}, ctx=${
        ctx ? 'yes' : 'no'
      }) — closing as failed`,
    );
    await this.failOnce(
      target,
      new Error('Video generation did not complete. Please try again.'),
    );
    return 'failed';
  }

  /** sweeper may close this task after ctx expired — it must still know which assets to delete */
  private async rememberInflightAssets(
    taskId: string,
    assets: TaskAssets | null,
  ): Promise<void> {
    if (!assets) return;
    const raw = await this.redis.hget(VIDEO_INFLIGHT_DATA_KEY, taskId);
    if (!raw) return;
    const data = { ...(JSON.parse(raw) as VideoInflightData), assets };
    await this.redis.hset(
      VIDEO_INFLIGHT_DATA_KEY,
      taskId,
      JSON.stringify(data),
    );
  }

  private ctxFromInflight(
    taskId: string,
    raw: string,
  ): Pick<
    VideoTaskContext,
    'taskId' | 'clientId' | 'body' | 'userId' | 'assets'
  > {
    const data = JSON.parse(raw) as VideoInflightData;
    return {
      taskId,
      assets: data.assets ?? null,
      clientId: data.clientId,
      userId: data.userId,
      // failTask อ่านจาก body แค่ organizationId / projectId
      body: {
        organizationId: data.organizationId,
        projectId: data.projectId,
      } as RequestVideoGenerateDto,
    };
  }

  @Span()
  private async loadCtx(taskId: string): Promise<VideoTaskContext | null> {
    const raw = await this.redis.get(videoCtxKey(taskId));
    return raw ? (JSON.parse(raw) as VideoTaskContext) : null;
  }

  @Span()
  private async fetchProviderStatus(
    ctx: VideoTaskContext,
  ): Promise<ProviderVideoResult> {
    const authHeader = ctx.authToken.startsWith('Bearer ')
      ? ctx.authToken
      : `Bearer ${ctx.authToken}`;
    const res = await axios.get(`${ctx.statusBaseUrl}/${ctx.videoTaskId}`, {
      headers: {
        'Content-Type': 'application/json',
        Authorization: authHeader,
      },
      httpsAgent: this.agent,
    });
    const data = normalizeProviderVideo(res.data);
    return { status: String(data?.status ?? ''), data };
  }

  /** GET สถานะได้ 4xx (ไม่ใช่ 429) = retry ก็ไม่หาย เช่น 404 Task not found — ปิดงานด้วยข้อความจริงทันที */
  private async failIfRejected(
    ctx: VideoTaskContext,
    error: unknown,
  ): Promise<boolean> {
    const status = (error as { response?: { status?: number } }).response
      ?.status;
    if (!status || status < 400 || status >= 500 || status === 429) {
      return false;
    }
    const apiBody = (error as { response?: { data?: any } }).response?.data;
    const message = unwrapProviderMessage(
      String(
        apiBody?.error?.message ?? apiBody?.message ?? (error as Error).message,
      ),
    );
    this.logger.error(
      `${tag(
        ctx.taskId,
      )} ❌ status request rejected: API ${status}: ${message}`,
    );
    await this.failOnce(ctx, new Error(message));
    return true;
  }

  @Span()
  private async schedulePollCheck(
    taskId: string,
    delayMs: number = VIDEO_POLL_INTERVAL_MS,
  ): Promise<void> {
    await this.videoQueue.add(
      VIDEO_JOB_POLL_CHECK,
      { taskId },
      {
        delay: delayMs,
        removeOnComplete: { age: 24 * 60 * 60 },
        removeOnFail: { age: 24 * 60 * 60 },
      },
    );
  }

  /**
   * ส่ง event ไปยัง Core Service ผ่าน Redis Pub/Sub
   */
  @Span()
  private async publishToCore(clientId: string, event: string, payload: any) {
    const parts = event.split(':');
    const channel = `worker:${parts[parts.length - 1] || 'event'}`;
    try {
      await this.redisPublisher.publish(
        channel,
        JSON.stringify({
          clientId,
          event,
          payload,
          timestamp: new Date().toISOString(),
          // core ต่อ trace จากตรงนี้ (WebsocketGateway.onWorkerMessage)
          [TRACE_CARRIER_KEY]: injectTraceContext(),
        }),
      );
    } catch (error) {
      this.logger.error(`Failed to publish event: ${(error as Error).message}`);
    }
  }

  /**
   * อัพเดทสถานะของ task ใน Redis
   */
  @Span()
  private async updateTaskStatus(taskId: string, updates: any) {
    const taskData = await this.redis.get(`task:${taskId}`);
    if (taskData) {
      const task = JSON.parse(taskData);
      const updatedTask = { ...task, ...updates };
      await this.redis.set(
        `task:${taskId}`,
        JSON.stringify(updatedTask),
        'EX',
        60 * 60,
      );
    }
  }

  // แยก builder แต่ละ model เป็น private method
  private readonly payloadBuilders: Record<
    string,
    (body: RequestVideoGenerateDto, modelDetail: any) => any
  > = {
    seedance1: this.buildSeedance1Payload.bind(this),
    seedance2: this.buildSeedance2Payload.bind(this),
    minimaxh3: this.buildMinimaxH3Payload.bind(this),
  };

  @Span()
  private async buildPayload(
    body: RequestVideoGenerateDto,
    sendConfig: any,
    taskId: string,
  ) {
    const builder = this.payloadBuilders[sendConfig?.type];
    if (!builder) {
      // ไม่มี builder = config ใน master_model_type ผิด retry ไปก็ไม่หาย
      throw new UnrecoverableError(
        `Unsupported video sendConfig.type: "${sendConfig?.type}"`,
      );
    }
    const payload = await builder(body, sendConfig);
    // ไม่ได้ตั้ง BYTEPLUS_CALLBACK_* → null → ไม่ใส่ field (ได้ผลจาก poll-check อย่างเดียว)
    // sendConfig.callback === false: provider ไม่มี callback_url (MiniMax-H3 — ไม่มีใน doc) → poll อย่างเดียว
    const callbackUrl =
      sendConfig?.callback === false
        ? null
        : buildByteplusVideoCallbackUrl(taskId);
    return callbackUrl ? { ...payload, callback_url: callbackUrl } : payload;
  }

  /**
   * presign เฉพาะค่าที่เป็น object key — ถ้าเป็น URL อยู่แล้ว (เช่น reference จาก workflow
   * ที่ presign ตั้งแต่ submit) ส่งต่อตรง ๆ ไม่ presign ซ้ำ
   *
   * @param value object key หรือ URL
   * @returns URL ที่ provider ดาวน์โหลดได้
   * @throws เมื่อ presign ไม่สำเร็จ — ยอมให้ job fail ดีกว่ายิง url ว่างไปหา provider
   */
  @Span()
  private async presignRef(value: string): Promise<string> {
    return this.storageUrl.toProviderUrl(value);
  }

  private async buildSeedance1Payload(
    body: RequestVideoGenerateDto,
    _modelDetail: any,
  ) {
    // seedance1 supports ONLY first_frame / last_frame image roles (no
    // reference_* roles like seedance2). Explicit frame slots (body.image) take
    // precedence, then fall back to image-type reference uploads (body.files) —
    // the seedance1 UI currently sends its uploads there. Video/audio files and
    // anything beyond two frames are unsupported by seedance1 → skipped.
    const frameRefs = [
      ...body.image.filter((ref): ref is string => Boolean(ref)),
      ...body.files.filter((f) => f.type === 'image').map((f) => f.url),
    ].slice(0, 2);

    const frameRoles = ['first_frame', 'last_frame'] as const;
    const frameContent = await Promise.all(
      frameRefs.map(async (ref, i) => ({
        type: 'image_url',
        image_url: {
          url: await this.presignRef(ref),
        },
        role: frameRoles[i],
      })),
    );

    return {
      model: body.model,
      content: [{ type: 'text', text: body.prompt }, ...frameContent],
      draft: body.draft,
      generate_audio: body.generateAudio,
      ratio: body.ratio,
      duration: body.duration,
      watermark: body.watermark,
      resolution: body.resolution,
    };
  }

  private async buildSeedance2Payload(
    body: RequestVideoGenerateDto,
    sendConfig: { framesRatio?: string; supportDraft?: boolean } | undefined,
  ) {
    // Final from a draft: the provider reuses the draft's prompt, media, duration and ratio;
    // resending any of them is rejected. `files` stays on the body only for credit.
    if (body.draftTaskId) {
      return {
        model: body.model,
        content: [{ type: 'draft_task', draft_task: { id: body.draftTaskId } }],
        resolution: body.resolution,
        watermark: body.watermark,
      };
    }
    const filesUrl = await Promise.all(
      body.files.map(async (file) => {
        if (file.type === 'image') {
          return {
            type: 'image_url',
            image_url: {
              url: await this.presignRef(file.url),
            },
            role: 'reference_image',
          };
        } else if (file.type === 'video') {
          return {
            type: 'video_url',
            video_url: {
              url: await this.presignRef(file.url),
            },
            role: 'reference_video',
          };
        } else {
          return {
            type: 'audio_url',
            audio_url: {
              url: await this.presignRef(file.url),
            },
            role: 'reference_audio',
          };
        }
      }),
    );
    return {
      model: body.model,
      content: [
        { type: 'text', text: body.prompt },
        ...filesUrl,
        ...(body.image[0]
          ? [
              {
                type: 'image_url',
                image_url: {
                  url: await this.presignRef(body.image[0]),
                },
                role: 'first_frame',
              },
            ]
          : []),
        ...(body.image[1]
          ? [
              {
                type: 'image_url',
                image_url: {
                  url: await this.presignRef(body.image[1]),
                },
                role: 'last_frame',
              },
            ]
          : []),
      ],
      ...(sendConfig?.supportDraft === false ? {} : { draft: body.draft }),
      generate_audio: body.generateAudio,
      // seedance 2.5 รับ frame ได้แค่ ratio "adaptive"
      ratio:
        body.image[0] && sendConfig?.framesRatio
          ? sendConfig.framesRatio
          : body.ratio,
      duration: body.duration,
      watermark: body.watermark,
      resolution: body.resolution,
    };
  }

  /**
   * MiniMax-H3 บน Huawei MaaS — ตาม doc CreateMiniMaxH3VideoGeneration
   * (https://support.huaweicloud.com/intl/en-us/model-call-maas/CreateMiniMaxH3VideoGeneration.html)
   *
   * - frame กับ reference ใช้ร่วมกันในคำขอเดียวไม่ได้ (doc: mutually exclusive) → มี frame ใช้ frame แล้วข้าม reference
   * - frame ตามตำแหน่ง: image[0] = first_frame, image[1] = last_frame (doc รับ last_frame อย่างเดียวได้)
   * - reference: รูป ≤ 9, วิดีโอ ≤ 3, เสียง ≤ 3 ตาม doc — เกินตัดทิ้งเงียบ ๆ (ฟอร์มกันไว้แล้ว)
   * - มี frame → ratio "adaptive" (doc: image-to-video ใช้ adaptive เสมอ) · text-to-video ต้องส่ง ratio จริง
   * - ไม่มีใน doc เลยไม่ส่ง: draft, watermark (doc มีแค่ aigc_watermark), seed, callback_url
   * - response_format "flat" = ผลไม่ห่อใต้ `task` (normalizeProviderVideo รับได้ทั้งสองแบบ)
   */
  private async buildMinimaxH3Payload(
    body: RequestVideoGenerateDto,
    sendConfig:
      | { aigcWatermark?: boolean; responseFormat?: string }
      | undefined,
  ) {
    const [first, last] = body.image ?? [];
    const frames = [
      ...(first ? [{ ref: first, role: 'first_frame' }] : []),
      ...(last ? [{ ref: last, role: 'last_frame' }] : []),
    ];
    const media =
      frames.length > 0
        ? await Promise.all(
            frames.map(async ({ ref, role }) => ({
              type: 'image_url',
              image_url: { url: await this.presignRef(ref) },
              role,
            })),
          )
        : await this.minimaxH3References(body.files ?? []);

    return {
      model: body.model,
      content: [{ type: 'text', text: body.prompt }, ...media],
      // doc: รับแค่ "768P"
      resolution: body.resolution || '768P',
      duration: body.duration,
      ratio: frames.length > 0 ? 'adaptive' : body.ratio,
      generate_audio: body.generateAudio ?? true,
      aigc_watermark: sendConfig?.aigcWatermark ?? false,
      response_format: sendConfig?.responseFormat ?? 'flat',
    };
  }

  /** reference ของ MiniMax-H3 ตามจำนวนสูงสุดใน doc — role reference_* เท่านั้น */
  private async minimaxH3References(files: RequestVideoGenerateDto['files']) {
    const limit = { image: 9, video: 3, audio: 3 } as const;
    const kept = (['image', 'video', 'audio'] as const).flatMap((kind) =>
      files.filter((f) => f.type === kind).slice(0, limit[kind]),
    );
    return Promise.all(
      kept.map(async (file) => {
        const key = `${file.type}_url` as const;
        return {
          type: key,
          [key]: { url: await this.presignRef(file.url) },
          role: `reference_${file.type}`,
        };
      }),
    );
  }

  async onModuleInit() {
    // upsert ด้วย id คงที่ — ทุก pod เรียกได้ ได้ scheduler ตัวเดียว
    await this.videoQueue.upsertJobScheduler(
      'video-sweep-scheduler',
      { every: VIDEO_SWEEP_EVERY_MS },
      {
        name: VIDEO_JOB_SWEEP,
        data: {},
        opts: { removeOnComplete: { count: 10 }, removeOnFail: { count: 10 } },
      },
    );
  }

  async onModuleDestroy() {
    await this.redisPublisher.quit();
  }
}
