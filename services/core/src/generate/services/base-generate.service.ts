import {
  GalleryRepository,
  injectTraceContext,
  isModelAllowed,
  LlmGatewayService,
  LogRepository,
  MasterdataModelTypeRepository,
  MasterModelTypeDto,
  OrganizationRepository,
  setActiveSpanAttributes,
  TRACE_CARRIER_KEY,
} from '@ai-media/share';
import { Logger } from '@nestjs/common';
import { AxiosRequestConfig } from 'axios';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { Span } from 'nestjs-otel';
import { GenerateHelperService } from './generate-helper.service';

export interface CreditQuotaResult {
  isQuotaExceeded: boolean;
  /** Credit amount reserved for this generation */
  incrementCredit: number;
  limitAllowance: number;
  usedCredit: number;
  onhandToken: number;
  /** Why the request was refused; set only when isQuotaExceeded */
  reason?: string;
}

/**
 * Template method base for all generation types (video, image, omni, dreamactor).
 * Subclasses implement type-specific payload building and credit checking;
 * the common validate → find-model → check-credit → call-API → queue → redis flow
 * lives here once.
 */
export abstract class BaseGenerateService {
  constructor(
    protected readonly generateHelperService: GenerateHelperService,
    protected readonly galleryRepo: GalleryRepository,
    protected readonly logrepo: LogRepository,
    protected readonly masterModelTypeRepo: MasterdataModelTypeRepository,
    protected readonly redis: Redis,
    protected readonly organizationRepository: OrganizationRepository,
    protected readonly llmGateway: LlmGatewayService,
  ) {}

  // ── Must override ────────────────────────────────────────────────────────────

  /** Prisma model type string, e.g. 'video', 'image', 'omnihumen', 'dreamactor' */
  protected abstract get modelType(): string;

  /**
   * Whether this generation type authenticates through the LLM gateway with the
   * organization's per-org key. When true, a missing key fails the request.
   * Override → true in gateway-backed types (image, video).
   */
  protected get usesLlmGateway(): boolean {
    return false;
  }

  /** BullMQ queue for this generation type */
  protected abstract get queue(): Queue;

  /**
   * Payload building has moved to each worker processor.
   * This stub exists only to satisfy TypeScript — it is never called.
   */
  protected async buildPayload(
    _body: any,
    _modelDetail: any,
  ): Promise<{ basePayload: any; axiosConfig: AxiosRequestConfig }> {
    throw new Error(
      'buildPayload must not be called in core — API call happens in worker',
    );
  }

  /** Credit quota check — logic differs significantly per type */
  protected abstract checkCreditQuota(
    userId: string,
    body: any,
    projectMember: any,
    cacheKey: string,
    modelDetail: MasterModelTypeDto,
  ): Promise<CreditQuotaResult>;

  /** Job data stored in BullMQ — differs per type */
  protected abstract buildQueueJobData(
    taskId: string,
    clientId: string,
    body: any,
    userId: string,
    apiRes: any,
    modelDetail: any,
    authorization: string | null,
  ): any;

  /** Gallery row data; return null to skip gallery creation */
  protected abstract buildGalleryData(
    taskId: string,
    body: any,
    user: any,
    creditResult: CreditQuotaResult,
  ): any;

  /** Log row data; return null to skip log creation (image pattern) */
  protected abstract buildLogData(
    taskId: string,
    body: any,
    user: any,
    creditResult: CreditQuotaResult,
  ): any;

  /** Shape of the { status: 200, data: ... } response */
  protected abstract buildReturnResponse(
    taskId: string,
    body: any,
    user: any,
    apiRes: any,
    creditResult: CreditQuotaResult,
  ): Promise<object>;

  // ── Can override (have defaults) ─────────────────────────────────────────────

  /** Redis cache key suffix; override to 'video_used' for video */
  /** เรียกหลัง job เข้าคิวสำเร็จ — default ไม่ทำอะไร (video ใช้ลงทะเบียนงานให้ sweeper) */
  protected async afterEnqueue(
    _taskId: string,
    _clientId: string,
    _userId: string,
    _body: any,
  ): Promise<void> {
    return;
  }

  protected getCreditCacheKeyPrefix(): string {
    return 'credit_used';
  }

  /** Token passed to getUsedCredit; video overrides with frame-rate formula */
  protected calculateCreditToken(_body: any): number {
    return 0;
  }

  /**
   * Extract the external task ID from the API response.
   * Default tries res.data.data.task_id then res.data.id.
   * Return null to keep body.taskId unchanged (image pattern).
   */
  protected extractExternalTaskId(apiRes: any): string | null {
    return apiRes?.data?.data?.task_id ?? apiRes?.data?.id ?? null;
  }

  /** Base Redis task metadata — override to add type-specific fields */
  protected buildRedisTaskMetadata(
    taskId: string,
    jobId: string | undefined,
    clientId: string,
    userId: string,
    body: any,
    _apiRes: any,
  ): object {
    return {
      taskId,
      jobId,
      clientId,
      userId,
      projectId: body.projectId,
      status: 'queued',
      type: this.modelType,
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * When true, the template skips buildPayload + axios.post so the external API
   * is called inside the worker processor instead (respects queue concurrency).
   * Only image overrides this to return true.
   */
  // protected get deferApiCallToWorker(): boolean {
  //   return false;
  // }

  /**
   * Credit check shared by every type: project and org must have room for the cost
   * (counting in-flight holds), then the member hold is reserved atomically.
   * A non-exceeded result means the hold is already placed.
   */
  @Span()
  protected async defaultCheckCreditQuota(
    userId: string,
    body: any,
    projectMember: any,
    _cacheKey: string,
    modelDetail: MasterModelTypeDto,
  ): Promise<CreditQuotaResult> {
    const token = this.calculateCreditToken(body);
    const onhandCredit = await this.generateHelperService.getUsedCredit(
      token,
      body,
      modelDetail,
    );

    if (!onhandCredit) {
      return {
        isQuotaExceeded: true,
        incrementCredit: 0,
        limitAllowance: 0,
        usedCredit: 0,
        onhandToken: 0,
        reason: 'Credit could not be calculated for this model',
      };
    }

    const cost = onhandCredit.credit || 0;
    const usedCredit =
      projectMember.holdCreditAllowance +
      projectMember.usedCreditAllowance +
      cost;
    const limitAllowance = projectMember.limitCreditAllowance || 0;
    const refuse = (reason: string): CreditQuotaResult => {
      Logger.error(reason);
      return {
        isQuotaExceeded: true,
        incrementCredit: cost,
        limitAllowance,
        usedCredit,
        onhandToken: onhandCredit.token,
        reason,
      };
    };

    const available = await this.generateHelperService.getAvailableCredit(
      body.projectId,
      body.organizationId,
    );
    if (cost > available.project) {
      return refuse(
        `Project credit remaining ${available.project} is not enough for ${cost}`,
      );
    }
    if (cost > available.organization) {
      return refuse(
        `Organization credit remaining ${available.organization} is not enough for ${cost}`,
      );
    }
    const reserved = await this.generateHelperService.reserveHold(
      userId,
      body.projectId,
      cost,
    );
    if (!reserved) {
      return refuse(
        `Token used ${usedCredit} exceed max credit ${limitAllowance}`,
      );
    }

    return {
      isQuotaExceeded: false,
      incrementCredit: onhandCredit.credit,
      limitAllowance,
      usedCredit,
      onhandToken: onhandCredit.token,
    };
  }

  // ── Template method ───────────────────────────────────────────────────────────

  @Span()
  async createGenerationTask(
    body: any,
    clientId: string,
  ): Promise<{ status: number; data: any }> {
    let taskId: string = body.taskId;
    let holdCredit = 0;
    let holdUserId = '';
    // once queued, the worker owns the hold (settle or refund) — core must not release it
    let enqueued = false;
    setActiveSpanAttributes({
      'task.id': String(taskId),
      'generate.type': this.modelType,
      'generate.model': String(body.model),
    });
    const cacheKey = `${body.organizationId}/${
      body.projectId
    }/${this.getCreditCacheKeyPrefix()}_${body.userId}`;

    try {
      const { user, projectMember, organizationId } =
        await this.generateHelperService.validateUserAndProject(
          body.userId,
          body.projectId,
        );

      if (!projectMember) return { status: 400, data: 'Team member not found' };
      // body.organizationId picks the gateway key and the org that pays; a tab left on
      // another org must not bill it for this project
      if (organizationId && organizationId !== body.organizationId) {
        return {
          status: 400,
          data: 'Project does not belong to the selected organization, please reload',
        };
      }
      if (user)
        await this.generateHelperService.logAudit(
          user.userId,
          'CREATE',
          body,
          taskId,
          this.modelType,
        );

      const modelDetail = await this.masterModelTypeRepo.findOne({
        where: { modelType: body.model, type: this.modelType, isActive: true },
      });
      if (!modelDetail) return { status: 400, data: 'Model not found' };

      // ทุกทาง (tab, workflow, photo event) ผ่านจุดนี้ — เช็คก่อนจอง credit
      const entitlement = await this.organizationRepository.findOne({
        where: { organizationId: body.organizationId },
        select: { allowedModelIds: true },
      });
      if (!isModelAllowed(entitlement?.allowedModelIds, modelDetail.id)) {
        return {
          status: 403,
          data: `MODEL_NOT_ALLOWED: this organization's plan does not include ${modelDetail.name ?? body.model}`,
        };
      }

      // before credit is reserved: an unknown kit or an over-long prompt must not leave a hold
      const brandKitError =
        await this.generateHelperService.brandKitPrompt.applyToGenerate(
          body,
          modelDetail,
        );
      if (brandKitError) return brandKitError;

      // Resolve the org's LLM gateway key BEFORE reserving credit, so a missing
      // key fails cleanly without leaving an orphaned credit hold. Gateway-backed
      // types (image/video) require it; others carry it for a future migration.
      // sendConfig.mode "direct": call the provider straight with the model's own key
      // (sendConfig.authorization), skipping the gateway — buildQueueJobData falls back
      // to that key when no gateway key is resolved here.
      const direct =
        (modelDetail?.sendConfig as { mode?: unknown } | null | undefined)
          ?.mode === 'direct';
      const authorization = direct
        ? null
        : await this.llmGateway.getOrCreateApiKey(body.organizationId);
      if (this.usesLlmGateway && !direct && !authorization) {
        return { status: 500, data: 'generate failed' };
      }

      const creditResult = await this.checkCreditQuota(
        user.userId,
        body,
        projectMember,
        cacheKey,
        modelDetail,
      );
      if (creditResult.isQuotaExceeded) {
        return {
          status: 400,
          data:
            creditResult.reason ??
            `Token used ${creditResult.usedCredit} exceed max credit ${creditResult.limitAllowance}`,
        };
      }
      holdCredit = creditResult.incrementCredit;
      holdUserId = user.userId;

      let apiRes: any = undefined;
      // if (!this.deferApiCallToWorker) {
      //   const { basePayload, axiosConfig } = await this.buildPayload(
      //     body,
      //     modelDetail,
      //   );
      //   Logger.debug('basePayload', basePayload);
      //   console.log('axiosConfig', axiosConfig);
      //   console.log('Calling external API with payload:', basePayload);
      //   apiRes = await axios.post(
      //     modelDetail.sendApi,
      //     basePayload,
      //     axiosConfig,
      //   );

      //   const externalTaskId = this.extractExternalTaskId(apiRes);
      //   if (externalTaskId) taskId = externalTaskId;
      // }

      const galleryData = this.buildGalleryData(
        taskId,
        body,
        user,
        creditResult,
      );
      if (galleryData && body.brandPrompt !== undefined) {
        galleryData.brandKitId = body.brandKitId;
      }
      if (galleryData) await this.galleryRepo.create({ data: galleryData });

      const logData = this.buildLogData(taskId, body, user, creditResult);
      if (logData) await this.logrepo.create({ data: logData });

      await this.redis.set(
        cacheKey,
        creditResult.usedCredit.toString(),
        'EX',
        60 * 60,
      );

      const job = await this.queue.add(
        this.modelType,
        {
          ...this.buildQueueJobData(
            taskId,
            clientId,
            body,
            user.userId,
            apiRes,
            modelDetail,
            authorization,
          ),
          // ให้ worker ต่อ trace เดียวกับ request นี้
          [TRACE_CARRIER_KEY]: injectTraceContext(),
        },
        {
          jobId: taskId,
          attempts: 3,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: 100,
          removeOnFail: 50,
        },
      );
      enqueued = true;

      await this.afterEnqueue(taskId, clientId, user.userId, body);

      await this.redis.set(
        `task:${taskId}`,
        JSON.stringify(
          this.buildRedisTaskMetadata(
            taskId,
            job.id,
            clientId,
            user.userId,
            body,
            apiRes,
          ),
        ),
        'EX',
        60 * 60,
      );

      console.log(
        `✅ ${this.modelType} Task created: ${taskId}, Job ID: ${job.id}`,
      );

      return {
        status: 200,
        data: await this.buildReturnResponse(
          taskId,
          body,
          user,
          apiRes,
          creditResult,
        ),
      };
    } catch (error) {
      console.error(`Error creating ${this.modelType} generation task:`, error);
      if (holdCredit > 0 && !enqueued) {
        await this.generateHelperService.cancelHoldAmount(
          holdCredit,
          holdUserId,
          body.projectId,
        );
      }
      this.generateHelperService.handleGenerationError(
        error,
        body.userId,
        this.modelType,
      );
      throw error;
    }
  }
}
