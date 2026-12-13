export function isUniqueViolation(err: { code?: string } | null | undefined): boolean {
  return err?.code === "23505"
}
