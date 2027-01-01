import clsx from "clsx"

/**
 * VIANES Brand Assets v1.0.0 — Official C3 Refined Mark & B2 Outlined Wordmark
 * Source of truth:
 *   docs/brand/vianes-brand/assets/logo/mark/vianes-mark-primary.svg
 *   docs/brand/vianes-brand/assets/logo/wordmark/vianes-wordmark-graphite.svg
 *   docs/brand/vianes-brand/assets/logo/horizontal/vianes-horizontal-light.svg
 *
 * Geometry is frozen; do not alter paths, stroke width, or letter kerning.
 * Compact marks (16–32px) default to monochrome adaptive fill (`var(--brand-mark)`):
 * Ember Orange `#C34718` in light mode, Apricot Accent `#FFAD69` in dark mode.
 */

const C3_LEFT_PATH =
  "M 29.833 94.813 H 90.667 C 118.907 94.813 155.813 106.893 181.96 139.027 C 191.807 151.127 199.533 165.28 215.413 198.333 L 251.98 274.44 C 241.213 287.88 221.187 303.553 194.333 303.553 C 159.88 303.553 130.84 282.787 112.667 248.967 Z"

const C3_RIGHT_PATH =
  "M 142.047 304.093 C 163.287 318.24 183.2 320.387 193.333 320.387 C 231.527 320.387 256.5 296.06 270.987 274.933 C 296 238.453 301.567 197.633 312.393 165.647 C 330.467 112.28 373.72 94.813 407.44 94.813 H 482.5 C 457.413 143.267 427.773 194.433 386.147 236.353 C 356.553 266.153 294.453 320.12 227.333 331.647 C 289.447 331.52 350.667 297.227 400.733 246.133 L 296.987 438.813 H 214.733 Z"

const B2_WORDMARK_PATHS = [
  "M275.8 0 19.2 -710H155.6L354.8 -145.2L553.4 -710H689.8L432.4 0Z",
  "M752 0V-710H882V0Z",
  "M953.2 0 1209.2 -710H1368L1624 0H1487.6L1429 -168H1147.8L1089.2 0ZM1186 -279.2H1391.2L1288.8 -578.6Z",
  "M1687 0V-710H1839.4L2144.8 -175.6V-710H2274.8V0H2118.8L1817 -519.2V0Z",
  "M2407 0V-710H2885V-596.8H2537V-411.8H2873V-300.2H2537V-113.2H2893V0Z",
  "M3275.4 16Q3187 16 3122.8 -15Q3058.6 -46 3022.1 -101.5Q2985.6 -157 2980 -231.4L3112 -238.6Q3118.2 -192.8 3138.6 -160.8Q3159 -128.8 3193.5 -112.4Q3228 -96 3277.4 -96Q3319.4 -96 3348.8 -106.4Q3378.2 -116.8 3393.7 -137.4Q3409.2 -158 3409.2 -188Q3409.2 -215.4 3396.1 -236.5Q3383 -257.6 3345.9 -275.1Q3308.8 -292.6 3236.2 -309.6Q3148.2 -330.2 3095.1 -355.8Q3042 -381.4 3018.1 -419.8Q2994.2 -458.2 2994.2 -516Q2994.2 -578.4 3024.9 -625.7Q3055.6 -673 3113 -699.5Q3170.4 -726 3250.2 -726Q3335 -726 3394.2 -695.5Q3453.4 -665 3487.4 -612Q3521.4 -559 3529 -490.4L3397.8 -483.6Q3393.4 -522.6 3374.9 -551.9Q3356.4 -581.2 3324.8 -597.6Q3293.2 -614 3248.2 -614Q3191.8 -614 3159.2 -588.3Q3126.6 -562.6 3126.6 -520.8Q3126.6 -492.2 3140.5 -473.3Q3154.4 -454.4 3189 -440.5Q3223.6 -426.6 3287 -412Q3382.4 -391.6 3438.3 -360.9Q3494.2 -330.2 3517.9 -289Q3541.6 -247.8 3541.6 -194.8Q3541.6 -130 3508.6 -82.5Q3475.6 -35 3415.8 -9.5Q3356 16 3275.4 16Z",
] as const

const WORDMARK_ASPECT = 3539.44 / 759.04
const LOCKUP_ASPECT = 4954.97334 / 928.16969

export type BrandMarkVariant = "adaptive" | "primary" | "accent" | "dual" | "mono"

export interface BrandMarkProps {
  /** Pixel size (applied to width and height of the 512×512 square canvas). Defaults to 20. */
  size?: number
  /** Color mode: adaptive switches Ember (#C34718) in light / Apricot (#FFAD69) in dark. */
  variant?: BrandMarkVariant
  className?: string
  title?: string
}

export function BrandMark({ size = 20, variant = "adaptive", className, title }: BrandMarkProps) {
  const fills: [string, string] =
    variant === "dual"
      ? ["var(--text-primary)", "var(--brand-mark)"]
      : variant === "primary"
        ? ["var(--brand-primary)", "var(--brand-primary)"]
        : variant === "accent"
          ? ["var(--brand-accent)", "var(--brand-accent)"]
          : variant === "mono"
            ? ["currentColor", "currentColor"]
            : ["var(--brand-mark)", "var(--brand-mark)"]

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 512 512"
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      className={clsx("shrink-0", className)}
    >
      {title && <title>{title}</title>}
      <path fill={fills[0]} d={C3_LEFT_PATH} />
      <path fill={fills[1]} d={C3_RIGHT_PATH} />
    </svg>
  )
}

export type BrandWordmarkVariant = "adaptive" | "primary" | "mono"

export interface BrandWordmarkProps {
  /** Wordmark height in pixels (width scales automatically to official B2 aspect ratio). Defaults to 14. */
  size?: number
  variant?: BrandWordmarkVariant
  className?: string
  title?: string
}

export function BrandWordmark({ size = 14, variant = "adaptive", className, title }: BrandWordmarkProps) {
  const fill = variant === "primary" ? "var(--brand-mark)" : variant === "mono" ? "currentColor" : "var(--text-primary)"
  const width = Math.round(size * WORDMARK_ASPECT * 100) / 100

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={width}
      height={size}
      viewBox="0 0 3539.44 759.04"
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      className={clsx("shrink-0", className)}
    >
      {title && <title>{title}</title>}
      <g transform="translate(8.52 8.52) scale(1)" fill={fill}>
        <g transform="translate(-19.2 726) scale(1)">
          {B2_WORDMARK_PATHS.map((d) => (
            <path key={d.slice(0, 12)} d={d} />
          ))}
        </g>
      </g>
    </svg>
  )
}

export type BrandLockupVariant = "adaptive" | "dual" | "mono"

export interface BrandLockupProps {
  /** Lockup height in pixels (width scales automatically to official horizontal lockup ratio). Defaults to 18. */
  size?: number
  variant?: BrandLockupVariant
  className?: string
  title?: string
}

export function BrandLockup({ size = 18, variant = "adaptive", className, title }: BrandLockupProps) {
  const markLeftFill =
    variant === "dual" ? "var(--text-primary)" : variant === "mono" ? "currentColor" : "var(--brand-mark)"
  const markRightFill = variant === "mono" ? "currentColor" : "var(--brand-mark)"
  const wordmarkFill = variant === "mono" ? "currentColor" : "var(--text-primary)"
  const width = Math.round(size * LOCKUP_ASPECT * 100) / 100

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={width}
      height={size}
      viewBox="0 0 4954.97334 928.16969"
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      className={clsx("shrink-0", className)}
    >
      {title && <title>{title}</title>}
      <g transform="translate(8.52 8.52) scale(1)">
        <g transform="translate(-79.01666 -251.12482) scale(2.64863)">
          <path fill={markLeftFill} d={C3_LEFT_PATH} />
          <path fill={markRightFill} d={C3_RIGHT_PATH} />
        </g>
        <g transform="translate(1415.53334 55.92518) scale(1)" fill={wordmarkFill}>
          <g transform="translate(-19.2 726) scale(1)">
            {B2_WORDMARK_PATHS.map((d) => (
              <path key={d.slice(0, 12)} d={d} />
            ))}
          </g>
        </g>
      </g>
    </svg>
  )
}
