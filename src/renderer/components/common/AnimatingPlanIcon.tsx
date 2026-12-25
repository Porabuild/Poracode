import type { SVGProps } from "react";

const PLAN_SVG_PROPS = {
  xmlns: "http://www.w3.org/2000/svg",
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

export function AnimatingPlanIcon({
  className,
  style,
  "aria-hidden": ariaHidden,
  stroke = PLAN_SVG_PROPS.stroke,
  strokeWidth = PLAN_SVG_PROPS.strokeWidth,
  fill = PLAN_SVG_PROPS.fill,
  ...props
}: SVGProps<SVGSVGElement>) {
  return (
    <span
      className={`relative inline-flex ${className ?? ""}`}
      {...(style !== undefined ? { style } : {})}
      {...(ariaHidden !== undefined ? { "aria-hidden": ariaHidden } : {})}
    >
      <svg
        {...PLAN_SVG_PROPS}
        stroke={stroke}
        strokeWidth={strokeWidth}
        fill={fill}
        className="size-full"
        {...props}
      >
        <path d="M13 6h8" />
        <path d="M13 12h8" />
        <path d="M13 18h8" />
      </svg>
      <svg
        {...PLAN_SVG_PROPS}
        stroke={stroke}
        strokeWidth={strokeWidth}
        fill={fill}
        aria-hidden="true"
        className="poracode-plan-check-1 pointer-events-none absolute inset-0 size-full"
      >
        <path d="m3 7 2 2 4-4" />
      </svg>
      <svg
        {...PLAN_SVG_PROPS}
        stroke={stroke}
        strokeWidth={strokeWidth}
        fill={fill}
        aria-hidden="true"
        className="poracode-plan-check-2 pointer-events-none absolute inset-0 size-full"
      >
        <path d="m3 17 2 2 4-4" />
      </svg>
    </span>
  );
}
