import axios from 'axios';
import { DelayedError } from 'bullmq';
import { AssetStepError } from './byteplus-asset.service';
import {
  VideoProcessor,
  directProviderKey,
  isProviderBusy,
  normalizeProviderVideo,
  pollEveryMs,
  unwrapProviderMessage,
} from './video.service';

jest.mock('ioredis', () => ({
  Redis: jest.fn().mockImplementation(() => ({ publish: jest.fn() })),
}));
jest.mock('axios');
jest.mock(
  'src/configs',
  () => ({ tosConfigs: () => ({ tosBucket: 'bucket' }) }),
  {
    virtual: true,
  },
);

const axiosGet = axios.get as jest.Mock;
const axiosPost = axios.post as jest.Mock;

/** in-memory Redis พอสำหรับ get/set(EX/NX)/del/exists + zset/hash ของ inflight */
const makeRedis = () => {
  const store = new Map<string, string>();
  const zset = new Map<string, number>();
  const hash = new Map<string, string>();
  // video-slot Lua (acquire = 2 keys, release = 1 key) แบบ in-memory — Lua จริงทดสอบกับ redis-server แยก
  const slots = new Map<string, Set<string>>();
  const owners = new Map<string, string>();
  const evalSlot = async (_lua: string, numKeys: number, ...a: unknown[]) => {
    if (numKeys === 2) {
      const [k, owner, , , limit, taskId] = a as string[];
      const set = slots.get(k) ?? new Set<string>();
      slots.set(k, set);
      if (set.has(taskId)) return 1;
      if (set.size >= Number(limit)) return 0;
      set.add(taskId);
      owners.set(owner, k);
      return 1;
    }
    const [owner, taskId] = a as string[];
    const k = owners.get(owner);
    if (!k) return 0;
    slots.get(k)?.delete(taskId);
    owners.delete(owner);
    return 1;
  };
  const multi = () => {
    const chain = {
      zrem: (_k: string, m: string) => (zset.delete(m), chain),
      hdel: (_k: string, f: string) => (hash.delete(f), chain),
      exec: async () => [],
    };
    return chain;
  };
  return {
    store,
    zset,
    hash,
    slots,
    eval: jest.fn(evalSlot),
    multi: jest.fn(multi),
    zrangebyscore: jest.fn(async (_k: string, _min: string, max: number) =>
      [...zset].filter(([, score]) => score <= max).map(([m]) => m),
    ),
    hget: jest.fn(async (_k: string, f: string) => hash.get(f) ?? null),
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: string, ...args: unknown[]) => {
      if (args.includes('NX') && store.has(k)) return null;
      store.set(k, v);
      return 'OK';
    }),
    del: jest.fn(async (k: string) => (store.delete(k) ? 1 : 0)),
    exists: jest.fn(async (k: string) => (store.has(k) ? 1 : 0)),
  };
};

const body = {
  organizationId: 'org',
  projectId: 'proj',
  model: 'seedance-1-5-pro',
  duration: 5,
};

describe('VideoProcessor (callback + poll-check)', () => {
  let redis: ReturnType<typeof makeRedis>;
  let queue: { add: jest.Mock; getJob: jest.Mock };
  let helper: Record<string, jest.Mock>;
  let gallery: { updateMany: jest.Mock; findOne: jest.Mock };
  let logs: { findOne: jest.Mock; updateMany: jest.Mock };
  let videoStorage: { storeVideoWithThumbnail: jest.Mock };
  let assetSvc: { swapImagesToAssets: jest.Mock; cleanup: jest.Mock };
  let processor: VideoProcessor;

  const ctx = {
    taskId: 't1',
    clientId: 'c1',
    body,
    userId: 'u1',
    statusBaseUrl: 'https://gw/tasks',
    authToken: 'key',
    videoTaskId: 'cgt-1',
    submittedAt: Date.now(),
  };
  const seedCtx = (overrides: Partial<typeof ctx> = {}) =>
    redis.store.set('video-ctx:t1', JSON.stringify({ ...ctx, ...overrides }));
  const succeeded = {
    data: {
      id: 'cgt-1',
      status: 'succeeded',
      content: { video_url: 'https://ark/v.mp4' },
      usage: { total_tokens: 100 },
    },
  };

  beforeEach(() => {
    redis = makeRedis();
    queue = { add: jest.fn(), getJob: jest.fn().mockResolvedValue(undefined) };
    helper = {
      logAudit: jest.fn(),
      saveProviderTaskId: jest.fn(),
      logError: jest.fn(),
      logStep: jest.fn(),
      getUsedCredit: jest.fn().mockResolvedValue({ credit: 5 }),
      updateUsedCreditSuccess: jest
        .fn()
        .mockResolvedValue({ usedCreditAllowance: 5, holdCreditAllowance: 0 }),
      updateUsedCreditFail: jest
        .fn()
        .mockResolvedValue({ usedCreditAllowance: 0, holdCreditAllowance: 0 }),
    };
    gallery = {
      updateMany: jest.fn(),
      findOne: jest.fn().mockResolvedValue({ id: 'g1' }),
    };
    logs = {
      findOne: jest.fn().mockResolvedValue({ usedCredit: 5 }),
      updateMany: jest.fn(),
    };
    videoStorage = {
      storeVideoWithThumbnail: jest
        .fn()
        .mockResolvedValue({ file: 'v.mp4', thumbnail: 'thumb.png' }),
    };
    assetSvc = {
      swapImagesToAssets: jest.fn().mockResolvedValue(null),
      cleanup: jest.fn(),
    };
    axiosGet.mockReset();
    axiosPost.mockReset();
    processor = new VideoProcessor(
      redis as never,
      gallery as never,
      logs as never,
      {} as never,
      {} as never,
      {
        resolveOutputUrl: jest.fn().mockResolvedValue('https://get'),
        toProviderUrl: jest.fn(async (v: string) => v),
      } as never,
      videoStorage as never,
      helper as never,
      { findOne: jest.fn().mockResolvedValue({}) } as never,
      queue as never,
      assetSvc as never,
    );
  });

  afterEach(() => {
    delete process.env.BYTEPLUS_CALLBACK_SECRET;
    delete process.env.BYTEPLUS_CALLBACK_BASE_URL;
  });

  it('submit: sends callback_url, stores ctx, frees the slot and schedules a poll-check', async () => {
    process.env.BYTEPLUS_CALLBACK_SECRET = 's';
    process.env.BYTEPLUS_CALLBACK_BASE_URL = 'https://core/api';
    axiosPost.mockResolvedValue({ data: { id: 'cgt-1' } });
    const job = {
      name: 'vdo-generate-queue',
      id: '1',
      data: {
        taskId: 't1',
        clientId: 'c1',
        userId: 'u1',
        statusBaseUrl: 'https://gw/tasks',
        sendApi: 'https://gw/create',
        sendConfig: {
          type: 'seedance1',
          configType: 'application/json',
          authorization: 'key',
        },
        body: {
          ...body,
          prompt: 'p',
          ratio: '1:1',
          resolution: '720p',
          image: [],
          files: [],
        },
      },
      updateData: jest.fn(),
    };
    const res = await processor.process(job);
    expect(res).toMatchObject({ submitted: true, videoTaskId: 'cgt-1' });
    expect(helper.saveProviderTaskId).toHaveBeenCalledWith('t1', 'cgt-1');
    // one error_logs row per step, traceable by taskId
    expect(helper.logStep.mock.calls.map((c: unknown[]) => c[1])).toEqual([
      'submit.start',
      'provider.submitted',
    ]);
    expect(helper.logStep).toHaveBeenCalledWith(
      'GenerateVideoService',
      'provider.submitted',
      'INFO',
      'u1',
      expect.objectContaining({ taskId: 't1', videoTaskId: 'cgt-1' }),
    );
    expect(helper.logAudit).toHaveBeenCalledWith(
      'u1',
      'CREATE',
      expect.anything(),
      't1',
      'GenerateVideo',
    );
    expect(axiosPost.mock.calls[0][1].callback_url).toMatch(
      /^https:\/\/core\/api\/webhooks\/byteplus\/video\/t1\?sig=[0-9a-f]{64}$/,
    );
    expect(JSON.parse(redis.store.get('video-ctx:t1')!)).toMatchObject({
      videoTaskId: 'cgt-1',
      authToken: 'key',
    });
    expect(queue.add).toHaveBeenCalledWith(
      'video-poll-check',
      { taskId: 't1' },
      expect.objectContaining({ delay: 120000 }),
    );
    expect(axiosGet).not.toHaveBeenCalled();
  });

  it('submit: polls with the org key used to create the task, not the model token', async () => {
    axiosPost.mockResolvedValue({ data: { id: 'cgt-1' } });
    const job = {
      name: 'vdo-generate-queue',
      id: '1',
      data: {
        taskId: 't1',
        clientId: 'c1',
        userId: 'u1',
        statusBaseUrl: 'https://gw/tasks',
        sendApi: 'https://gw/create',
        authorization: 'org-key',
        sendConfig: {
          type: 'seedance1',
          configType: 'application/json',
          authorization: 'model-key',
        },
        body: { ...body, prompt: 'p', ratio: '1:1', resolution: '720p', image: [], files: [] },
      },
      updateData: jest.fn(),
    };
    await processor.process(job);
    expect(axiosPost.mock.calls[0][2].headers.Authorization).toBe('Bearer org-key');

    axiosGet.mockResolvedValue({ data: { id: 'cgt-1', status: 'running' } });
    await processor.process({ name: 'video-poll-check', data: { taskId: 't1' } });
    expect(axiosGet.mock.calls[0][1].headers.Authorization).toBe('Bearer org-key');
  });

  it('finalize (callback) completes once even when poll-check also finishes it', async () => {
    seedCtx();
    axiosGet.mockResolvedValue(succeeded);
    await processor.process({ name: 'video-finalize', data: { taskId: 't1' } });
    // ctx is gone after finalize; a racing poll-check must not run the success path again
    seedCtx();
    await processor.process({
      name: 'video-poll-check',
      data: { taskId: 't1' },
    });
    expect(videoStorage.storeVideoWithThumbnail).toHaveBeenCalledTimes(1);
    expect(helper.updateUsedCreditSuccess).toHaveBeenCalledTimes(1);
    expect(
      helper.logStep.mock.calls.filter(
        (c: unknown[]) => c[1] === 'finalize.success',
      ),
    ).toHaveLength(1);
    expect(helper.logStep.mock.calls[0][1]).toBe('callback.received');
    expect(gallery.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ genneratedStatus: 'SUCCESS' }),
      }),
    );
  });

  it('finalize.success records provider render time to split render from callback lag', async () => {
    seedCtx();
    axiosGet.mockResolvedValue({
      data: { ...succeeded.data, created_at: 1795290433, updated_at: 1795290569 },
    });
    await processor.process({ name: 'video-finalize', data: { taskId: 't1' } });
    const step = helper.logStep.mock.calls.find(
      (c: unknown[]) => c[1] === 'finalize.success',
    );
    expect(step[4]).toMatchObject({
      providerCreatedAt: 1795290433,
      providerUpdatedAt: 1795290569,
      providerRenderMs: 136000,
    });
  });

  it('submit marks the gallery PROCESSING so history after refresh shows generating', async () => {
    axiosPost.mockResolvedValue({ data: { id: 'cgt-1' } });
    await processor.process({
      name: 'vdo-generate-queue',
      id: '1',
      data: {
        taskId: 't1',
        clientId: 'c1',
        userId: 'u1',
        statusBaseUrl: 'https://gw/tasks',
        sendApi: 'https://gw/create',
        sendConfig: { type: 'seedance1', configType: 'application/json' },
        body: {
          ...body,
          prompt: 'p',
          ratio: '1:1',
          resolution: '720p',
          image: [],
          files: [],
        },
      },
      updateData: jest.fn(),
    });
    expect(gallery.updateMany).toHaveBeenCalledWith({
      where: { taskId: 't1', genneratedStatus: { in: ['PENDING', 'QUEUED'] } },
      data: { genneratedStatus: 'PROCESSING' },
    });
  });

  it('upload-success carries galleryId and is sent after the gallery row is SUCCESS', async () => {
    seedCtx();
    axiosGet.mockResolvedValue(succeeded);
    await processor.process({ name: 'video-finalize', data: { taskId: 't1' } });
    const publish = (processor as any).redisPublisher.publish as jest.Mock;
    const idx = publish.mock.calls.findIndex(
      ([, raw]) => JSON.parse(raw).event === 'worker:video-upload-success',
    );
    expect(JSON.parse(publish.mock.calls[idx][1]).payload).toMatchObject({
      taskId: 't1',
      galleryId: 'g1',
    });
    const successWrite =
      gallery.updateMany.mock.invocationCallOrder[
        gallery.updateMany.mock.calls.findIndex(
          ([a]) => a.data.genneratedStatus === 'SUCCESS',
        )
      ];
    expect(successWrite).toBeLessThan(publish.mock.invocationCallOrder[idx]);
  });

  it('provider failed → fail path (refund + FAILED), never reports success', async () => {
    seedCtx();
    axiosGet.mockResolvedValue({ data: { status: 'failed' } });
    await processor.process({ name: 'video-finalize', data: { taskId: 't1' } });
    expect(helper.updateUsedCreditFail).toHaveBeenCalledTimes(1);
    expect(helper.updateUsedCreditSuccess).not.toHaveBeenCalled();
    expect(gallery.updateMany).toHaveBeenCalledWith({
      where: { taskId: 't1' },
      data: { genneratedStatus: 'FAILED' },
    });
  });

  const publishedError = (): { message: string } | undefined => {
    const publish = (processor as any).redisPublisher.publish as jest.Mock;
    const call = publish.mock.calls.find(
      ([, raw]) => JSON.parse(raw).event === 'worker:video-error',
    );
    return call ? JSON.parse(call[1]).payload : undefined;
  };

  it('provider failed with an error message → user gets the provider message', async () => {
    seedCtx();
    axiosGet.mockResolvedValue({
      data: {
        status: 'failed',
        error: {
          code: 'InputImageSensitiveContentDetected',
          message: 'The input image may contain real person.',
        },
      },
    });
    await processor.process({ name: 'video-finalize', data: { taskId: 't1' } });
    expect(publishedError()?.message).toBe(
      'The input image may contain real person.',
    );
  });

  it('provider failed without an error body → falls back to the status', async () => {
    seedCtx();
    axiosGet.mockResolvedValue({ data: { status: 'expired' } });
    await processor.process({ name: 'video-finalize', data: { taskId: 't1' } });
    expect(publishedError()?.message).toBe('provider task expired');
  });

  it('finalize before ctx exists throws so BullMQ retries', async () => {
    await expect(
      processor.process({ name: 'video-finalize', data: { taskId: 't1' } }),
    ).rejects.toThrow('not found yet');
  });

  it('finalize when the provider is not terminal yet leaves the task to poll-check', async () => {
    seedCtx();
    axiosGet.mockResolvedValue({ data: { status: 'running' } });
    const res = await processor.process({
      name: 'video-finalize',
      data: { taskId: 't1' },
    });
    expect(res).toEqual({ pending: 'running' });
    expect(redis.store.has('video-final:t1')).toBe(false);
  });

  it('poll-check still running → reschedules', async () => {
    seedCtx();
    axiosGet.mockResolvedValue({ data: { status: 'running' } });
    await processor.process({
      name: 'video-poll-check',
      data: { taskId: 't1' },
    });
    expect(queue.add).toHaveBeenCalledWith(
      'video-poll-check',
      { taskId: 't1' },
      expect.objectContaining({ delay: 120000 }),
    );
  });

  it('poll-check past 20 minutes → fails and refunds once', async () => {
    seedCtx({ submittedAt: Date.now() - 21 * 60 * 1000 });
    await processor.process({
      name: 'video-poll-check',
      data: { taskId: 't1' },
    });
    expect(helper.updateUsedCreditFail).toHaveBeenCalledTimes(1);
    expect(axiosGet).not.toHaveBeenCalled();
  });

  it('poll-check with a transient status error retries instead of failing', async () => {
    seedCtx();
    axiosGet.mockRejectedValue(new Error('ECONNRESET'));
    await processor.process({
      name: 'video-poll-check',
      data: { taskId: 't1' },
    });
    expect(helper.updateUsedCreditFail).not.toHaveBeenCalled();
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  const httpError = (status: number, message: string) =>
    Object.assign(new Error(`Request failed with status code ${status}`), {
      response: { status, data: { error: { message } } },
    });

  it('poll-check 404 → fails right away with the gateway message and writes error_logs', async () => {
    seedCtx();
    axiosGet.mockRejectedValue(httpError(404, 'Task not found'));
    const res = await processor.process({
      name: 'video-poll-check',
      data: { taskId: 't1' },
    });
    expect(res).toEqual({ rejected: true });
    expect(helper.updateUsedCreditFail).toHaveBeenCalledTimes(1);
    expect(helper.logError).toHaveBeenCalledWith(
      'GenerateVideoService',
      'u1',
      'Task not found',
      expect.any(String),
      expect.objectContaining({ taskId: 't1' }),
    );
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('poll-check 503 → still retries', async () => {
    seedCtx();
    axiosGet.mockRejectedValue(httpError(503, 'busy'));
    await processor.process({ name: 'video-poll-check', data: { taskId: 't1' } });
    expect(helper.updateUsedCreditFail).not.toHaveBeenCalled();
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('callback 404 → fails once instead of throwing for a BullMQ retry', async () => {
    seedCtx();
    axiosGet.mockRejectedValue(httpError(404, 'Task not found'));
    await expect(
      processor.process({ name: 'video-finalize', data: { taskId: 't1' } }),
    ).resolves.toEqual({ rejected: true });
    expect(helper.updateUsedCreditFail).toHaveBeenCalledTimes(1);
  });

  it('storage failure after the lock → task is closed as failed, not left processing', async () => {
    seedCtx();
    axiosGet.mockResolvedValue(succeeded);
    videoStorage.storeVideoWithThumbnail.mockRejectedValue(
      new Error('tos down'),
    );
    await processor.process({ name: 'video-finalize', data: { taskId: 't1' } });
    expect(helper.updateUsedCreditFail).toHaveBeenCalledTimes(1);
    expect(redis.store.has('video-ctx:t1')).toBe(false);
  });

  describe('seedance2 assets', () => {
    const assets = { groupId: 'g1', assetIds: ['a1'] };
    const seedance2Job = () => ({
      name: 'vdo-generate-queue',
      id: '1',
      data: {
        taskId: 't1',
        clientId: 'c1',
        userId: 'u1',
        statusBaseUrl: 'https://gw/tasks',
        sendApi: 'https://gw/create',
        sendConfig: {
          type: 'seedance2',
          configType: 'application/json',
          authorization: 'key',
        },
        body: {
          ...body,
          prompt: 'p',
          image: [],
          files: [{ type: 'image', url: 'https://s3/face.png' }],
        },
      },
      updateData: jest.fn(),
    });

    it('submit swaps images to assets before POST and keeps them in ctx + job data', async () => {
      assetSvc.swapImagesToAssets.mockImplementation(async (payload) => {
        payload.content[1].image_url.url = 'asset://a1';
        return assets;
      });
      axiosPost.mockResolvedValue({ data: { id: 'cgt-1' } });
      const job = seedance2Job();
      await processor.process(job);

      expect(axiosPost.mock.calls[0][1].content[1]).toEqual({
        type: 'image_url',
        image_url: { url: 'asset://a1' },
        role: 'reference_image',
      });
      expect(JSON.parse(redis.store.get('video-ctx:t1')!).assets).toEqual(
        assets,
      );
      expect(job.updateData).toHaveBeenCalledWith(
        expect.objectContaining({ videoTaskId: 'cgt-1', assets }),
      );
      expect(assetSvc.cleanup).not.toHaveBeenCalled();
    });

    const submitPayload = async (
      sendConfig: Record<string, unknown>,
      bodyExtra: Record<string, unknown>,
    ) => {
      axiosPost.mockResolvedValue({ data: { id: 'cgt-1' } });
      const job = seedance2Job();
      Object.assign(job.data.sendConfig, sendConfig);
      Object.assign(job.data.body, { ratio: '16:9', draft: false }, bodyExtra);
      await processor.process(job);
      return axiosPost.mock.calls[0][1];
    };

    it('frames + sendConfig.framesRatio → sends that ratio (seedance 2.5)', async () => {
      const payload = await submitPayload(
        { framesRatio: 'adaptive' },
        { files: [], image: ['https://s3/first.png'] },
      );
      expect(payload.ratio).toBe('adaptive');
      expect(payload.content[1].role).toBe('first_frame');
    });

    it('framesRatio leaves reference-only requests on the chosen ratio', async () => {
      const payload = await submitPayload({ framesRatio: 'adaptive' }, {});
      expect(payload.ratio).toBe('16:9');
    });

    it('no framesRatio keeps the chosen ratio for frames (seedance 2.0)', async () => {
      const payload = await submitPayload(
        {},
        { files: [], image: ['https://s3/first.png'] },
      );
      expect(payload.ratio).toBe('16:9');
    });

    it('supportDraft false drops the draft field; unset keeps it', async () => {
      expect(await submitPayload({ supportDraft: false }, {})).not.toHaveProperty(
        'draft',
      );
      axiosPost.mockClear();
      expect(await submitPayload({}, {})).toHaveProperty('draft', false);
    });

    it('draftTaskId sends only the draft_task item, resolution and watermark', async () => {
      const payload = await submitPayload(
        { supportDraft: true, supportDraftFinal: true },
        {
          draftTaskId: 'cgt-draft-1',
          resolution: '1080p',
          watermark: false,
          files: [{ type: 'video', url: '', duration: 5 }],
          image: ['https://s3/first.png'],
        },
      );
      expect(payload).toEqual({
        model: expect.any(String),
        content: [{ type: 'draft_task', draft_task: { id: 'cgt-draft-1' } }],
        resolution: '1080p',
        watermark: false,
      });
    });

    it('submit publishes preparing k/N for the asset step', async () => {
      assetSvc.swapImagesToAssets.mockImplementation(
        async (_payload, _taskId, onAssetReady) => {
          await onAssetReady(0, 1);
          await onAssetReady(1, 1);
          return assets;
        },
      );
      axiosPost.mockResolvedValue({ data: { id: 'cgt-1' } });
      await processor.process(seedance2Job());

      const publish = (processor as any).redisPublisher.publish as jest.Mock;
      const preparing = publish.mock.calls
        .map(([, raw]) => JSON.parse(raw))
        .filter(
          (m) =>
            m.event === 'worker:video-progress' &&
            m.payload.stage === 'preparing',
        )
        .map((m) => [m.clientId, m.payload.current, m.payload.total]);
      expect(preparing).toEqual([
        ['c1', 0, 1],
        ['c1', 1, 1],
      ]);
    });

    it('video POST rejected → assets are deleted', async () => {
      assetSvc.swapImagesToAssets.mockResolvedValue(assets);
      axiosPost.mockRejectedValue({
        response: { status: 400, data: { error: { message: 'bad' } } },
      });
      await expect(processor.process(seedance2Job())).rejects.toThrow('bad');
      expect(assetSvc.cleanup).toHaveBeenCalledWith('t1', assets);
    });

    it('finalize and timeout delete the assets stored in ctx', async () => {
      seedCtx({ assets } as never);
      axiosGet.mockResolvedValue(succeeded);
      await processor.process({
        name: 'video-finalize',
        data: { taskId: 't1' },
      });
      expect(assetSvc.cleanup).toHaveBeenCalledWith('t1', assets);

      redis.store.clear();
      assetSvc.cleanup.mockClear();
      seedCtx({ assets, submittedAt: Date.now() - 60 * 60 * 1000 } as never);
      await processor.process({
        name: 'video-poll-check',
        data: { taskId: 't1' },
      });
      expect(assetSvc.cleanup).toHaveBeenCalledWith('t1', assets);
    });

    it('asset network error (ETIMEDOUT) → job waits in the queue, task not failed', async () => {
      assetSvc.swapImagesToAssets.mockRejectedValue(
        new AssetStepError(
          'network',
          'ETIMEDOUT',
          'CreateAssetGroup:  ETIMEDOUT',
        ),
      );
      const job = {
        ...seedance2Job(),
        timestamp: Date.now(),
        moveToDelayed: jest.fn(),
      };
      await expect(processor.process(job, 'tok')).rejects.toBeInstanceOf(
        DelayedError,
      );
      expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'tok');
      expect(axiosPost).not.toHaveBeenCalled();
      expect(helper.logError).not.toHaveBeenCalled();
      expect(helper.updateUsedCreditFail).not.toHaveBeenCalled();
      expect(helper.logStep.mock.calls.map((c: unknown[]) => c[1])).toEqual([
        'submit.start',
        'asset.failed',
        'queue.delayed',
      ]);
      expect(helper.logStep).toHaveBeenCalledWith(
        'GenerateVideoService',
        'asset.failed',
        'WARN',
        'u1',
        expect.objectContaining({ kind: 'network', providerCode: 'ETIMEDOUT' }),
      );
    });

    it('asset rejected (bad image) → fails once and BullMQ will not retry', async () => {
      assetSvc.swapImagesToAssets.mockRejectedValue(
        new AssetStepError('rejected', undefined, 'asset a1 Failed'),
      );
      const job = {
        ...seedance2Job(),
        timestamp: Date.now(),
        moveToDelayed: jest.fn(),
      };
      const err = await processor.process(job, 'tok').catch((e: Error) => e);
      expect(err).toBeInstanceOf(AssetStepError);
      expect((err as Error).name).toBe('UnrecoverableError');
      expect(job.moveToDelayed).not.toHaveBeenCalled();
      expect(helper.logError).toHaveBeenCalledTimes(1);
      expect(helper.logError.mock.calls[0][4]).toMatchObject({
        assetKind: 'rejected',
        providerDetail: 'asset a1 Failed',
      });
    });

    it('seedance1 never touches the asset library', async () => {
      axiosPost.mockResolvedValue({ data: { id: 'cgt-1' } });
      const job = seedance2Job();
      job.data.sendConfig.type = 'seedance1';
      await processor.process(job);
      expect(assetSvc.swapImagesToAssets).not.toHaveBeenCalled();
    });
  });

  describe('sweeper', () => {
    const OLD = Date.now() - 31 * 60 * 1000;
    const register = (taskId = 't1', enqueuedAt = OLD) => {
      redis.zset.set(taskId, enqueuedAt);
      redis.hash.set(
        taskId,
        JSON.stringify({
          clientId: 'c1',
          userId: 'u1',
          organizationId: 'org',
          projectId: 'proj',
        }),
      );
    };
    const sweep = () =>
      processor.process({ name: 'video-sweep', data: {} }) as Promise<
        Record<string, number>
      >;

    it('does nothing when no task is older than 30 minutes', async () => {
      register('t1', Date.now());
      expect(await sweep()).toEqual({ checked: 0 });
      expect(helper.updateUsedCreditFail).not.toHaveBeenCalled();
    });

    it('skips a task whose submit job is still waiting in the queue', async () => {
      register();
      queue.getJob.mockResolvedValue({ getState: async () => 'waiting' });
      const res = await sweep();
      expect(res.alive).toBe(1);
      expect(helper.updateUsedCreditFail).not.toHaveBeenCalled();
      expect(redis.zset.has('t1')).toBe(true);
    });

    it('skips a submitted task that poll-check can still close', async () => {
      register();
      seedCtx({ submittedAt: Date.now() - 5 * 60 * 1000 });
      queue.getJob.mockResolvedValue({ getState: async () => 'completed' });
      expect((await sweep()).alive).toBe(1);
      expect(helper.updateUsedCreditFail).not.toHaveBeenCalled();
    });

    it('fails + refunds a task the worker never picked up / died on, and notifies the user', async () => {
      register();
      queue.getJob.mockResolvedValue({ getState: async () => 'failed' });
      expect((await sweep()).failed).toBe(1);
      expect(helper.updateUsedCreditFail).toHaveBeenCalledTimes(1);
      expect(gallery.updateMany).toHaveBeenCalledWith({
        where: { taskId: 't1' },
        data: { genneratedStatus: 'FAILED' },
      });
      expect(publishedError()?.message).toMatch(/did not complete/);
      expect(redis.zset.has('t1')).toBe(false);
      expect(redis.hash.has('t1')).toBe(false);
    });

    it('never refunds twice when the task was already finalized', async () => {
      register();
      redis.store.set('video-final:t1', '1');
      expect((await sweep()).cleared).toBe(1);
      expect(helper.updateUsedCreditFail).not.toHaveBeenCalled();
      expect(redis.zset.has('t1')).toBe(false);
    });

    it('finalize removes the task from the inflight set', async () => {
      register('t1', Date.now());
      seedCtx();
      axiosGet.mockResolvedValue(succeeded);
      await processor.process({
        name: 'video-finalize',
        data: { taskId: 't1' },
      });
      expect(redis.zset.has('t1')).toBe(false);
    });
  });

  describe('gateway-wrapped provider error', () => {
    const inner =
      "The request failed because the input image 'content[1]' may contain real person. Request id: 0217";
    const wrapped = `Video generation task HTTP 400: ${JSON.stringify({
      error: {
        code: 'InputImageSensitiveContentDetected.PrivacyInformation',
        message: inner,
        param: '',
        type: 'BadRequest',
      },
    })}`;

    it('unwraps the provider message from the gateway string', () => {
      expect(unwrapProviderMessage(wrapped)).toBe(inner);
    });

    it('keeps plain text and broken JSON as is', () => {
      expect(unwrapProviderMessage('quota exceeded')).toBe('quota exceeded');
      expect(unwrapProviderMessage('bad {json')).toBe('bad {json');
    });

    it('submit rejected by the gateway → user gets only the provider message', async () => {
      axiosPost.mockRejectedValue({
        message: 'Request failed with status code 400',
        response: { status: 400, data: { error: { message: wrapped } } },
      });
      const job = {
        name: 'vdo-generate-queue',
        id: '1',
        attemptsMade: 0,
        data: {
          taskId: 't1',
          clientId: 'c1',
          userId: 'u1',
          statusBaseUrl: 'https://gw/tasks',
          sendApi: 'https://gw/create',
          sendConfig: {
            type: 'seedance1',
            configType: 'application/json',
            authorization: 'key',
          },
          body: { ...body, prompt: 'p', ratio: '1:1', image: [], files: [] },
        },
        updateData: jest.fn(),
      };
      await expect(processor.process(job)).rejects.toThrow(inner);
      expect(publishedError()?.message).toBe(inner);
    });
  });
  describe('provider slot limit', () => {
    const submitJob = (
      overrides: { maxConcurrent?: number; timestamp?: number } = {},
    ) => ({
      name: 'vdo-generate-queue',
      id: 't1',
      timestamp: overrides.timestamp ?? Date.now(),
      data: {
        taskId: 't1',
        clientId: 'c1',
        userId: 'u1',
        statusBaseUrl: 'https://gw/tasks',
        sendApi: 'https://gw/create',
        sendConfig: {
          type: 'seedance1',
          configType: 'application/json',
          authorization: 'key',
          maxConcurrent: overrides.maxConcurrent,
        },
        body: { ...body, prompt: 'p', image: [], files: [] },
      },
      updateData: jest.fn(),
      moveToDelayed: jest.fn(),
    });
    const holders = () => [
      ...(redis.slots.get('video:slots:seedance-1-5-pro') ?? []),
    ];

    it('slot full → job is delayed in the queue, never POSTed or failed', async () => {
      redis.slots.set('video:slots:seedance-1-5-pro', new Set(['other']));
      const job = submitJob({ maxConcurrent: 1 });
      await expect(processor.process(job, 'tok')).rejects.toBeInstanceOf(
        DelayedError,
      );
      expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'tok');
      expect(axiosPost).not.toHaveBeenCalled();
      expect(helper.updateUsedCreditFail).not.toHaveBeenCalled();
      expect(holders()).toEqual(['other']);
    });

    it('submit holds a slot until finalize releases it', async () => {
      axiosPost.mockResolvedValue({ data: { id: 'cgt-1' } });
      await processor.process(submitJob());
      expect(holders()).toEqual(['t1']);

      axiosGet.mockResolvedValue(succeeded);
      await processor.process({
        name: 'video-finalize',
        data: { taskId: 't1' },
      });
      expect(holders()).toEqual([]);
    });

    it('provider 429 → slot released and job delayed instead of failed', async () => {
      axiosPost.mockRejectedValue({
        response: { status: 429, data: { error: { message: 'too many' } } },
      });
      const job = submitJob();
      await expect(processor.process(job, 'tok')).rejects.toBeInstanceOf(
        DelayedError,
      );
      expect(job.moveToDelayed).toHaveBeenCalled();
      expect(helper.updateUsedCreditFail).not.toHaveBeenCalled();
      expect(holders()).toEqual([]);
    });

    it('still busy after 20 minutes in the queue → fails and refunds', async () => {
      axiosPost.mockRejectedValue({
        response: { status: 429, data: { error: { message: 'too many' } } },
      });
      const job = submitJob({ timestamp: Date.now() - 21 * 60 * 1000 });
      const err = await processor.process(job, 'tok').catch((e: Error) => e);
      expect((err as Error).message).toBe('too many');
      // already waited the whole window: a BullMQ retry would fail + notify again
      expect((err as Error).name).toBe('UnrecoverableError');
      expect(job.moveToDelayed).not.toHaveBeenCalled();
      expect(helper.updateUsedCreditFail).toHaveBeenCalledTimes(1);
      expect(holders()).toEqual([]);
    });

    it('other provider errors still fail right away', async () => {
      axiosPost.mockRejectedValue({
        response: { status: 400, data: { error: { message: 'bad prompt' } } },
      });
      const job = submitJob();
      await expect(processor.process(job, 'tok')).rejects.toThrow('bad prompt');
      expect(job.moveToDelayed).not.toHaveBeenCalled();
      expect(holders()).toEqual([]);
    });

    it.each([
      [429, 'x', true],
      [400, 'Video generation task HTTP 429: {}', true],
      [400, 'RateLimitExceeded.EndpointRPMExceeded', true],
      [400, 'concurrency limit reached', true],
      [503, 'ServerOverloaded', true],
      [400, 'QuotaExceeded', false],
      [400, 'prompt is too long', false],
    ])('isProviderBusy(%s, %s) = %s', (status, message, busy) => {
      expect(isProviderBusy(status, message)).toBe(busy);
    });
  });

  describe('minimaxh3 (Huawei MaaS MiniMax-H3)', () => {
    const minimaxJob = (
      bodyExtra: Record<string, unknown> = {},
      sendExtra: Record<string, unknown> = {},
    ) => ({
      name: 'vdo-generate-queue',
      id: '1',
      data: {
        taskId: 't1',
        clientId: 'c1',
        userId: 'u1',
        statusBaseUrl: 'https://maas/v1/video/generations',
        sendApi: 'https://maas/v1/video/generations',
        authorization: 'org-key',
        sendConfig: {
          type: 'minimaxh3',
          configType: 'application/json',
          authorization: '',
          callback: false,
          pollEverySec: 15,
          ...sendExtra,
        },
        body: {
          ...body,
          model: 'MiniMax-H3',
          prompt: 'p',
          ratio: '16:9',
          resolution: '768P',
          duration: 5,
          generateAudio: true,
          draft: true,
          watermark: true,
          image: [],
          files: [],
          ...bodyExtra,
        },
      },
      updateData: jest.fn(),
    });
    const submit = async (
      bodyExtra: Record<string, unknown> = {},
      sendExtra: Record<string, unknown> = {},
    ) => {
      axiosPost.mockResolvedValue({ data: { task_id: 'v2-1' } });
      await processor.process(minimaxJob(bodyExtra, sendExtra));
      return axiosPost.mock.calls[0][1];
    };

    it('text-to-video sends only doc fields — no draft / watermark / callback_url', async () => {
      process.env.BYTEPLUS_CALLBACK_SECRET = 's';
      process.env.BYTEPLUS_CALLBACK_BASE_URL = 'https://core/api';
      expect(await submit()).toEqual({
        model: 'MiniMax-H3',
        content: [{ type: 'text', text: 'p' }],
        resolution: '768P',
        duration: 5,
        ratio: '16:9',
        generate_audio: true,
        aigc_watermark: false,
        response_format: 'flat',
      });
    });

    it('frames → adaptive ratio, first/last roles, references dropped', async () => {
      const payload = await submit({
        image: ['https://s3/a.png', 'https://s3/b.png'],
        files: [{ type: 'image', url: 'https://s3/ref.png' }],
      });
      expect(payload.ratio).toBe('adaptive');
      expect(payload.content.slice(1)).toEqual([
        {
          type: 'image_url',
          image_url: { url: 'https://s3/a.png' },
          role: 'first_frame',
        },
        {
          type: 'image_url',
          image_url: { url: 'https://s3/b.png' },
          role: 'last_frame',
        },
      ]);
    });

    it('last frame alone keeps the last_frame role', async () => {
      const payload = await submit({ image: ['', 'https://s3/b.png'] });
      expect(payload.content[1].role).toBe('last_frame');
    });

    it('references use image_url / video_url / audio_url and doc limits', async () => {
      const payload = await submit({
        files: [
          ...Array.from({ length: 10 }, (_, i) => ({
            type: 'image',
            url: `i${i}`,
          })),
          ...Array.from({ length: 4 }, (_, i) => ({
            type: 'video',
            url: `v${i}`,
            duration: 3,
          })),
          { type: 'audio', url: 'a0' },
        ],
      });
      const items = payload.content.slice(1);
      expect(
        items.filter((c: any) => c.role === 'reference_image'),
      ).toHaveLength(9);
      expect(
        items.filter((c: any) => c.role === 'reference_video'),
      ).toHaveLength(3);
      expect(items.find((c: any) => c.role === 'reference_video')).toEqual({
        type: 'video_url',
        video_url: { url: 'v0' },
        role: 'reference_video',
      });
      expect(items.find((c: any) => c.role === 'reference_audio')).toEqual({
        type: 'audio_url',
        audio_url: { url: 'a0' },
        role: 'reference_audio',
      });
      expect(payload.ratio).toBe('16:9');
    });

    it('task_id (flat or wrapped in task) becomes the provider task id; poll every pollEverySec', async () => {
      axiosPost.mockResolvedValue({
        data: { task: { task_id: 'v2-9', status: 'queued' } },
      });
      const res = await processor.process(minimaxJob());
      expect(res).toMatchObject({ videoTaskId: 'v2-9' });
      expect(helper.saveProviderTaskId).toHaveBeenCalledWith('t1', 'v2-9');
      expect(queue.add).toHaveBeenCalledWith(
        'video-poll-check',
        { taskId: 't1' },
        expect.objectContaining({ delay: 15000 }),
      );
      expect(JSON.parse(redis.store.get('video-ctx:t1')!).pollEveryMs).toBe(
        15000,
      );
    });

    it('succeeded result → stores result_url and charges billed seconds as tokens', async () => {
      seedCtx({ pollEveryMs: 15000 } as never);
      axiosGet.mockResolvedValue({
        data: {
          task_id: 'v2-1',
          status: 'succeeded',
          content: { result_url: 'https://obs/out.mp4' },
          usage: {
            total_seconds: 12,
            output_seconds: 5,
            input_seconds: 3,
            input_audio_seconds: 4,
          },
        },
      });
      await processor.process({
        name: 'video-poll-check',
        data: { taskId: 't1' },
      });
      expect(videoStorage.storeVideoWithThumbnail).toHaveBeenCalledWith(
        expect.objectContaining({ sourceUrl: 'https://obs/out.mp4' }),
      );
      // 5 out + 3 input video; reference audio is free
      expect(helper.getUsedCredit).toHaveBeenCalledWith(
        8,
        expect.anything(),
        expect.anything(),
      );
    });

    it('still running → next poll-check uses the model interval', async () => {
      seedCtx({ pollEveryMs: 15000 } as never);
      axiosGet.mockResolvedValue({
        data: { task: { task_id: 'v2-1', status: 'running' } },
      });
      expect(
        await processor.process({
          name: 'video-poll-check',
          data: { taskId: 't1' },
        }),
      ).toEqual({ pending: 'running' });
      expect(queue.add).toHaveBeenCalledWith(
        'video-poll-check',
        { taskId: 't1' },
        expect.objectContaining({ delay: 15000 }),
      );
    });
  });

  describe('normalizeProviderVideo', () => {
    it('leaves a BytePlus response as it is', () => {
      const data = {
        id: 'cgt-1',
        status: 'succeeded',
        content: { video_url: 'u' },
        usage: { completion_tokens: 9, total_tokens: 9 },
      };
      expect(normalizeProviderVideo(data)).toEqual(data);
    });

    it('unwraps task, maps task_id / result_url and seconds', () => {
      expect(
        normalizeProviderVideo({
          task: {
            task_id: 'v2-1',
            status: 'succeeded',
            content: { result_url: 'u' },
            usage: { output_seconds: 15 },
          },
        }),
      ).toMatchObject({
        id: 'v2-1',
        status: 'succeeded',
        content: { video_url: 'u', result_url: 'u' },
        usage: { total_tokens: 15, completion_tokens: 15 },
      });
    });

    it('no usage → 0 tokens so the credit falls back to the body', () => {
      expect(
        normalizeProviderVideo({ task_id: 'x', status: 'failed' }).usage,
      ).toEqual({
        total_tokens: 0,
        completion_tokens: 0,
      });
    });

    it('pollEveryMs: sendConfig.pollEverySec or the 2-minute default', () => {
      expect(pollEveryMs({ pollEverySec: 15 })).toBe(15000);
      expect(pollEveryMs({})).toBe(120000);
      expect(pollEveryMs(undefined)).toBe(120000);
    });
  });
});

describe('directProviderKey (sendConfig.mode)', () => {
  it('returns undefined without mode "direct" — the gateway key is used', () => {
    expect(directProviderKey(undefined, {})).toBeUndefined();
    expect(directProviderKey({ type: 'minimaxh3' }, { HUAWEI_MAAS_API_KEY: 'k' })).toBeUndefined();
  });

  it('uses HUAWEI_MAAS_API_KEY from env when mode is "direct"', () => {
    expect(directProviderKey({ mode: 'direct' }, { HUAWEI_MAAS_API_KEY: 'env-key' })).toBe('env-key');
  });
});
