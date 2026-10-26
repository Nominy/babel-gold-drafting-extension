export class MaiError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'MaiError';
  }
}
