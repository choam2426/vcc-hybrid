export const themes = {
  dark: {
    bg: "#0d1117", text: "#f0f6fc", muted: "#9198a1", grid: "#3d444d", track: "#151b23", band: "#2a1a10",
    series: { full: "#59636e", pi: "#6e7681", "pi-vcc": "#4493f8", "vcc-hybrid": "#ff7b39" },
  },
};

export const W = 1200;
export const PAD = 24;
export const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', 'Apple SD Gothic Neo', 'Malgun Gothic', 'Noto Sans KR', Helvetica, Arial, sans-serif";
export const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
