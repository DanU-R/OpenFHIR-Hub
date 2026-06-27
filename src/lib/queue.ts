import { Queue, QueueEvents } from 'bullmq'
import IORedis from 'ioredis'

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379'

// Reuse the same ioredis version bullmq bundles to avoid type conflicts.
export const redis = new IORedis(redisUrl, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
}) as any

export const transformQueue = new Queue('transform', {
  connection: redis,
  defaultJobOptions: {
    attempts: 5,
    backoff: {
      type: 'exponential',
      delay: 60_000, // 1m → 5m → 15m → ... (PER-S3)
    },
    removeOnComplete: { count: 100, age: 3600 },
    removeOnFail: { count: 500 },
  },
})

export const queueEvents = new QueueEvents(transformQueue.name, { connection: redis })

export const QUEUE_NAME = 'transform'

redis.on('error', (err: Error) => {
  // eslint-disable-next-line no-console
  console.error('[redis] connection error:', err.message)
})
