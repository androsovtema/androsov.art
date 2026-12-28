export interface DotOptions {
  /** dither: equal dots, tone is their number. halftone: even grid, tone is their size */
  mode: 'dither' | 'halftone';
  shape: 'square' | 'round';
  /** css px */
  size: number;
  /** css px between dots */
  gap: number;
  /** how much ink overall, 1 is neutral */
  density: number;
  /** 1 is neutral, higher separates light and dark more */
  contrast: number;
  /** horizontal point (0..1) of the picture kept in view on narrow screens */
  focus: number;
}

const NEIGHBORS = [[1, 0], [2, 0], [-1, 1], [0, 1], [1, 1], [0, 2]] as const;
const clamp = (value: number) => Math.min(1, Math.max(0, value));

export async function mountDots(root: HTMLElement, src: string, initial: DotOptions) {
  const options = { ...initial };
  const canvas = root.querySelector('canvas')!;
  const context = canvas.getContext('2d')!;

  // createImageBitmap, unlike Image.decode(), does not wait for the tab to be painted
  const response = await fetch(src);
  const picture = await createImageBitmap(await response.blob());

  /** Draws the picture onto a cols x rows grid and returns how much ink each cell needs, 0..1; -1 is sky */
  function inkAmounts(cols: number, rows: number) {
    const ratio = picture.width / picture.height;
    // fill the width, but stay tall enough on phones, where the sides are cropped instead
    const drawH = Math.max(cols / ratio, rows);
    const drawW = drawH * ratio;
    const x = Math.min(0, Math.max(cols - drawW, cols / 2 - drawW * options.focus));

    const grid = new OffscreenCanvas(cols, rows).getContext('2d', { willReadFrequently: true })!;
    grid.imageSmoothingQuality = 'high';
    grid.drawImage(picture, x, 0, drawW, drawH);
    const { data } = grid.getImageData(0, 0, cols, rows);

    const tones: number[] = [];
    for (let i = 0; i < data.length; i += 4) if (data[i + 3]! > 200) tones.push(data[i]!);
    tones.sort((a, b) => a - b);
    const low = tones[Math.floor(tones.length * 0.02)] ?? 0;
    const high = tones[Math.floor(tones.length * 0.98)] ?? 255;

    const ink = new Float32Array(cols * rows).fill(-1);
    for (let i = 0; i < ink.length; i++) {
      if (data[i * 4 + 3]! < 128) continue;
      const tone = clamp((data[i * 4]! - low) / Math.max(high - low, 1));
      const dark = clamp((1 - tone - 0.5) * options.contrast + 0.5);
      ink[i] = clamp((0.07 + 0.86 * dark) * options.density);
    }
    return ink;
  }

  /** Atkinson dithering: every cell becomes 0 or 1 */
  function dither(ink: Float32Array, cols: number, rows: number) {
    const sky = Uint8Array.from(ink, (value) => (value < 0 ? 1 : 0));
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const i = y * cols + x;
        if (sky[i]) continue;
        const on = ink[i]! >= 0.5 ? 1 : 0;
        const error = (ink[i]! - on) / 8;
        ink[i] = on;
        for (const [dx, dy] of NEIGHBORS) {
          const j = (y + dy) * cols + x + dx;
          if (x + dx >= 0 && x + dx < cols && y + dy < rows && !sky[j]) ink[j]! += error;
        }
      }
    }
  }

  let drawn = '';
  function draw() {
    const width = root.clientWidth;
    const height = root.clientHeight * (width < 600 ? 0.55 : 0.66);
    const cell = options.size + options.gap;
    const cols = Math.ceil(width / cell);
    const rows = Math.ceil(height / cell);
    const scale = Math.max(1, Math.round(devicePixelRatio));
    // the observer also fires for sizes that change nothing
    const state = JSON.stringify([cols, rows, scale, options]);
    if (!cols || !rows || state === drawn) return;
    drawn = state;

    const ink = inkAmounts(cols, rows);
    if (options.mode === 'dither') dither(ink, cols, rows);

    canvas.width = cols * cell * scale;
    canvas.height = rows * cell * scale;
    canvas.style.width = `${cols * cell}px`;
    canvas.style.height = `${rows * cell}px`;
    context.scale(scale, scale);
    context.fillStyle = getComputedStyle(root).color;
    context.beginPath();
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const amount = ink[y * cols + x]!;
        if (amount <= 0) continue;
        const size = options.mode === 'halftone' ? options.size * Math.sqrt(amount) : options.size;
        const cx = (x + 0.5) * cell;
        const cy = (y + 0.5) * cell;
        if (options.shape === 'round') {
          context.moveTo(cx + size / 2, cy);
          context.arc(cx, cy, size / 2, 0, Math.PI * 2);
        } else {
          context.rect(cx - size / 2, cy - size / 2, size, size);
        }
      }
      // one path per row keeps the fill fast
      context.fill();
      context.beginPath();
    }
  }

  let frame = 0;
  const redraw = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(draw);
  };
  draw();
  new ResizeObserver(redraw).observe(root);

  return (changes: Partial<DotOptions>) => {
    Object.assign(options, changes);
    draw();
  };
}
