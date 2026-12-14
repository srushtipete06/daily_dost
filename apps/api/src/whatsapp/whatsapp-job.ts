export interface WhatsappJob {
  tenantId: string;
  messageId: string;
  requestId: string;
  outboxId?: string;
  dlqId?: string;
  replayJobId?: string;
}
