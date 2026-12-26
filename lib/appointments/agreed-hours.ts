/**
 * The hours offered for an agreed time, every half hour from 5 in the morning
 * to 9 at night. A list instead of a time field: there "12" was saved as
 * midnight when the customer had agreed noon.
 */
export const AGREED_HOURS: { value: string; label: string }[] = Array.from(
  { length: 33 },
  (_, i) => {
    const hour = 5 + Math.floor(i / 2)
    const minutes = i % 2 === 0 ? "00" : "30"
    const part =
      hour < 12
        ? "de la mañana"
        : hour === 12
          ? "del mediodía"
          : hour < 19
            ? "de la tarde"
            : "de la noche"
    return {
      value: `${String(hour).padStart(2, "0")}:${minutes}`,
      label: `${hour > 12 ? hour - 12 : hour}:${minutes} ${part}`,
    }
  }
)
