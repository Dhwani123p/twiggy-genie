/** A rule violation that should be reported to the caller (HTTP 4xx / MCP isError), never a crash. */
export class DomainError extends Error {
  constructor(
    public code: string,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const HTTP_STATUS: Record<string, number> = {
  NOT_FOUND: 404,
  DISH_NOT_FOUND: 404,
  RESTAURANT_NOT_FOUND: 404,
  ORDER_NOT_FOUND: 404,
  UNAUTHORIZED: 401,
  INVALID_CREDENTIALS: 401,
  EMAIL_TAKEN: 409,
  RATE_LIMITED: 429,
};
