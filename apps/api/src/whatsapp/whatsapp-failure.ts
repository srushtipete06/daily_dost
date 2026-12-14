export type WhatsappFailureCategory = 'business_rule' | 'provider_rejected' | 'retry_exhausted';

export class PermanentWhatsappError extends Error {
  constructor(
    readonly category: Exclude<WhatsappFailureCategory, 'retry_exhausted'>,
    readonly code: string,
    readonly httpStatus?: number,
  ) {
    super(code);
    this.name = 'PermanentWhatsappError';
  }
}

export function terminalFailure(error: unknown): {
  category: WhatsappFailureCategory;
  safeCode: string;
  httpStatus?: number;
} {
  if (error instanceof PermanentWhatsappError) {
    return {
      category: error.category,
      safeCode: error.code,
      ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
    };
  }
  return { category: 'retry_exhausted', safeCode: 'delivery_failed_after_retries' };
}
