const two = (value: number) => String(value).padStart(2, "0");

/** The day where the operator is, as 2026-12-25. In UTC it is another one for hours of each day. */
export function localDay(date: Date): string {
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

export function localMinute(date: Date): string {
  return `${localDay(date)} ${two(date.getHours())}:${two(date.getMinutes())}`;
}
