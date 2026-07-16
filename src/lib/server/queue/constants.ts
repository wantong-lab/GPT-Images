export const IMAGE_GENERATION_QUEUE_NAME = 'image-generation' as const;
export const IMAGE_GENERATION_QUEUE_PREFIX = 'bull' as const;
export const IMAGE_GENERATION_JOB_NAME = 'generate-image' as const;
export const IMAGE_GENERATION_PAYLOAD_VERSION = 1 as const;
export const IMAGE_GENERATION_COMPLETED_RETENTION = { age: 3_600, count: 1_000 } as const;
export const IMAGE_GENERATION_FAILED_RETENTION = { age: 86_400, count: 1_000 } as const;

// Short aliases keep queue consumers from duplicating the deployment-level names.
export const QUEUE_NAME = IMAGE_GENERATION_QUEUE_NAME;
export const QUEUE_PREFIX = IMAGE_GENERATION_QUEUE_PREFIX;
