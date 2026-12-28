import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { ZoomableImageStage } from '@/shared/ui/ZoomableImageStage';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

let resize: () => void;
let width: number;

beforeEach(() => {
  width = 400;
  vi.stubGlobal('PointerEvent', MouseEvent);
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function load(w = 800, h = 400) {
  const image = screen.getByRole('img');
  Object.defineProperties(image, { naturalWidth: { value: w }, naturalHeight: { value: h } });
  fireEvent.load(image);
  const canvas = image.parentElement!;
  canvas.setPointerCapture = vi.fn();
  return { image, canvas };
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

test('fit uses the available viewport, while actual size and manual zoom use intrinsic pixels', () => {
  render(<ZoomableImageStage src="blob:a" alt="chart.svg" />);
  const { image, canvas } = load();
  expect(screen.getByText('50%')).toBeTruthy();
  expect(image.style.width).toBe('400px');
  expect(image.style.top).toBe('50px');
  click('diagram.zoomIn');
  expect(image.style.width).toBe('500px');
  click('diagram.zoomOut');
  expect(image.style.width).toBe('400px');
  click('filePreview.actualSize');
  expect(image.style.width).toBe('800px');
  width = 200;
  act(() => resize());
  expect(screen.getByText('100%')).toBeTruthy();
  click('diagram.fit');
  expect(screen.getByText('25%')).toBeTruthy();
  width = 320;
  act(() => resize());
  expect(screen.getByText('40%')).toBeTruthy();
  fireEvent.doubleClick(canvas);
  expect(screen.getByText('100%')).toBeTruthy();
  fireEvent.doubleClick(canvas);
  expect(screen.getByText('40%')).toBeTruthy();
});

test('wheel stays on the canvas, zooms around the pointer, and respects bounds even for huge files', () => {
  render(<ZoomableImageStage src="blob:a" alt="photo.png" />);
  const { canvas, image } = load(4000, 2000);
  expect(screen.getByText('10%')).toBeTruthy();
  expect(fireEvent.wheel(canvas, { deltaY: -100, clientX: 0, cancelable: true })).toBe(false);
  expect(image.style.left).toBe('0px');
  expect(image.style.width).toBe('500px');
  for (let i = 0; i < 20; i++) fireEvent.wheel(canvas, { deltaY: -100 });
  expect(screen.getByText('500%')).toBeTruthy();
  for (let i = 0; i < 20; i++) fireEvent.wheel(canvas, { deltaY: 100 });
  expect(screen.getByText('10%')).toBeTruthy();
});

test('a resized viewport recenters an axis that no longer overflows', () => {
  render(<ZoomableImageStage src="blob:a" alt="chart.svg" />);
  const { canvas, image } = load();
  click('filePreview.actualSize');
  fireEvent.pointerDown(canvas, { clientX: 0, clientY: 0 });
  fireEvent.pointerMove(canvas, { clientX: 100, clientY: 10 });
  expect(image.style.left).toBe('-100px');
  width = 1000;
  act(() => resize());
  expect(image.style.left).toBe('100px');
  expect(image.style.top).toBe('-40px');
  width = 400;
  act(() => resize());
  expect(image.style.left).toBe('-200px');
});

test('pan clamps each axis, stops on pointer release, and resets on fit and source changes', () => {
  const { rerender } = render(<ZoomableImageStage src="blob:a" alt="chart.svg" />);
  const { canvas, image } = load();
  click('filePreview.actualSize');
  fireEvent.pointerDown(canvas, { clientX: 40, clientY: 20 });
  fireEvent.pointerMove(canvas, { clientX: 900, clientY: -900 });
  expect(image.style.left).toBe('0px');
  expect(image.style.top).toBe('-100px');
  fireEvent.pointerUp(canvas);
  fireEvent.pointerMove(canvas, { clientX: 80, clientY: 60 });
  expect(image.style.top).toBe('-100px');
  click('diagram.fit');
  expect(image.style.top).toBe('50px');
  click('filePreview.actualSize');
  expect(image.style.left).toBe('-200px');
  fireEvent.pointerDown(canvas, { clientX: 0, clientY: 0 });
  fireEvent.pointerMove(canvas, { clientX: -500, clientY: 500 });
  expect(image.style.left).toBe('-400px');
  rerender(<ZoomableImageStage src="blob:b" alt="other.jpg" />);
  const next = load(600, 600);
  expect(next.image.style.left).toBe('50px');
  expect(screen.getByText('50%')).toBeTruthy();
});
