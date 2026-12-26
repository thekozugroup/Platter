/** Palette used for generated avatars — picked to stay legible on both themes. */
const AVATAR_COLORS = ['#5b8def', '#e0654f', '#3fa66a', '#c07ad6', '#d99b3a', '#3fa8b8'] as const;

export function pickAvatarColor(seed: string): string {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length] ?? AVATAR_COLORS[0];
}
