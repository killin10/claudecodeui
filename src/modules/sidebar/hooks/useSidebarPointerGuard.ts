import { useCallback, useEffect, useRef } from 'react';

/** Track presses started inside a sidebar region, even when released outside it. */
export function useSidebarPointerGuard(onRelease?: (cancelled: boolean) => void) {
  // A second finger lifting must not end the first pointer's interaction.
  const pressed = useRef(new Set<number>());
  const onPointerDown = useCallback(({ pointerId }: { pointerId: number }) => {
    pressed.current.add(pointerId);
  }, []);

  useEffect(() => {
    const pointers = pressed.current;
    const release = (event: PointerEvent) => {
      const cancelled = event.type === 'pointercancel';
      const wasPressed = pointers.delete(event.pointerId);
      if (pointers.size === 0 && (wasPressed || cancelled)) onRelease?.(cancelled);
    };
    const reset = () => {
      pointers.clear();
      onRelease?.(true);
    };
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
    window.addEventListener('blur', reset);
    return () => {
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
      window.removeEventListener('blur', reset);
    };
  }, [onRelease]);

  return { pressed, onPointerDown };
}
