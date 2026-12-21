// One error type for every backend, with a code an app can act on:
//   not_installed   the command isn't there          not_signed_in   the CLI or API has no login or key
//   refused         the model declined               cut_off         the answer hit max_tokens
//   bad_answer      no JSON, or it didn't fit twice  timeout         took longer than allowed
//   failed          anything else (the message says what)
export class LlmError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
    Object.assign(this, extra);
  }
}
