// Colours more than one layer paints with, and the one conversion they share.

// Rover's own blue: an unstyled shape, a cluster, a sketch in progress.
export const ROVER_BLUE = "#2563eb"

// The white ring that keeps a dot readable on any basemap.
export const HALO = "rgba(255, 255, 255, 0.9)"

// OpenLayers takes an [r, g, b, a] array, which lets a fill be translucent
// without the caller having to write rgba() by hand. Hex is the format everyone
// actually passes; any other CSS colour is handed through untouched, and its
// opacity is whatever the colour itself says.
export function withOpacity(color, opacity) {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color)
  if (!hex) return color

  let digits = hex[1]
  if (digits.length === 3) digits = digits.split("").map((d) => d + d).join("")

  return [
    parseInt(digits.slice(0, 2), 16),
    parseInt(digits.slice(2, 4), 16),
    parseInt(digits.slice(4, 6), 16),
    opacity,
  ]
}
