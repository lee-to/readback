import type { ReactNode } from "react";

const shapes = {
  guide: <><circle cx="9" cy="9" r="7" /><path d="m12.6 5.4-2.4 4.8-4.8 2.4 2.4-4.8z" /></>,
  warning: <><path d="m9 2 7.2 13H1.8Z"/><path d="M9 6v4m0 2.3v.2"/></>,
  failure: <><circle cx="9" cy="9" r="7"/><path d="m6.5 6.5 5 5m0-5-5 5"/></>,
  idea: <><path d="M6.5 12c0-2-2.2-2.5-2.2-5.3a4.7 4.7 0 0 1 9.4 0c0 2.8-2.2 3.3-2.2 5.3zM7.5 15h3"/></>,
  question: <><circle cx="9" cy="9" r="7"/><path d="M7 6.8a2 2 0 1 1 3.3 1.6C9.3 9 9 9.3 9 10.4m0 2v.2"/></>,
  expand: <path d="M3 7V3h4m4 0h4v4m0 4v4h-4m-4 0H3v-4" />,
  "panel-right": <><rect x="2.5" y="3.5" width="13" height="11" rx="1.5" /><path d="M10.5 4v10" /></>,
  collapse: <path d="M7 3v4H3m12 0h-4V3m0 12v-4h4M3 11h4v4" />,
  chevron: <path d="m7 4.5 4.5 4.5L7 13.5" />,
  navigate: <path d="M4.5 13.5 13 5m-7 0h7v7" />,
  check: <path d="m3 9 4 4 8-8" />,
  more: <g fill="currentColor" stroke="none">
    <circle cx="3.5" cy="9" r="1.45" /><circle cx="9" cy="9" r="1.45" /><circle cx="14.5" cy="9" r="1.45" />
  </g>,
  branch: <><circle cx="5" cy="4" r="2" /><circle cx="5" cy="14" r="2" /><circle cx="13" cy="5" r="2" />
    <path d="M5 6v6m0-2c5 0 8-1 8-3" /></>,
  history: <><circle cx="9" cy="9" r="6" /><path d="M9 5v4l3 2" /></>,
  pause: <path d="M6 4v10m6-10v10" />,
  search: <><circle cx="7.5" cy="7.5" r="5" /><path d="m11.2 11.2 4 4" /></>,
};

export function Icon({ name }: { name: keyof typeof shapes }) {
  return <svg className={`rb-icon rb-icon-${name}`} width="15" height="15" viewBox="0 0 18 18"
    fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"
    aria-hidden="true" focusable="false">{shapes[name]}</svg>;
}

export function DisclosureSummary({ children, primary }: { children: ReactNode; primary?: boolean }) {
  return <summary className={primary ? "disclosure-summary primary" : "disclosure-summary"}><Icon name="chevron" /><span>{children}</span></summary>;
}
