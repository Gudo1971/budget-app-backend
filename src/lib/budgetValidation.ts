export function validateBudgetMonth(value: unknown, field = "month"): string | null {
  if (
    typeof value !== "string" ||
    !/^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/.test(value)
  ) {
    return `${field} must be a valid month in YYYY-MM format`;
  }
  return null;
}

export function validateBudgetAmount(value: unknown, field: string): string | null {
  const error = `${field} must be a finite, non-negative amount with at most two decimal places`;
  if (typeof value !== "number" && typeof value !== "string") {
    return error;
  }

  const text = String(value);
  const match = /^[+-]?(?:\d+(?:\.(\d+))?|\.(\d+))(?:e([+-]?\d+))?$/i.exec(text);
  const amount = Number(value);
  if (!match || !Number.isFinite(amount) || amount < 0) {
    return error;
  }

  const fractionalDigits = (match[1] ?? match[2] ?? "").length;
  const exponent = Number(match[3] ?? 0);
  return fractionalDigits - exponent <= 2 ? null : error;
}
