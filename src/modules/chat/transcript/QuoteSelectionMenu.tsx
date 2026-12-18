import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { CopyIcon, MessageSquarePlusIcon, TextQuoteIcon } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

import { copyTextToClipboard } from '@/shared/utils';

/** The gap kept between the menu and the edge of the window. */
const VIEWPORT_PADDING_PX = 8;

/** How far outside the highlighted text a right-click still counts as on it. */
const SELECTION_HIT_SLOP_PX = 3;

/** The gap beside a mouse or keyboard selection. */
const TOOLBAR_GAP_PX = 8;

/** Keep touch handles clear of the dock when either edge has room. */
const TOUCH_SELECTION_MARGIN_PX = 16;

/**
 * How long a selection has to stay unchanged before the toolbar is shown for
 * it, when no mouse release marks its end: dragging a touch handle or
 * extending with the keyboard changes it many times on the way.
 */
const SELECTION_SETTLE_MS = 250;

/**
 * How long after a press on the toolbar the selection is still allowed to
 * vanish without taking the toolbar with it. On a phone the tap that lands on
 * a button can clear the selection first, and the click arrives after.
 */
const TOOLBAR_PRESS_GRACE_MS = 400;

type QuoteSelectionMenuProps = {
  /** The transcript's scroll container: only text selected inside it can be quoted. */
  containerRef: RefObject<HTMLElement>;
  onQuoteInReply: (selectedText: string, prefix?: string) => void;
  /** Absent when a new session cannot be started from here, which hides that item. */
  onQuoteInNewSession?: (selectedText: string) => void;
};

type MenuAction = {
  key: string;
  label: string;
  icon: LucideIcon;
  onSelect: () => void;
  showDividerBefore?: boolean;
};

/** Where highlighted text is on screen, which is what its toolbar is placed against. */
type SelectionAnchor = {
  /** The start of the first highlighted line; a mouse selection's toolbar sits above it. */
  firstLineLeft: number;
  firstLineTop: number;
  /** The lower edge of the whole selection, including wrapped lines. */
  bottom: number;
  /** The visible transcript bounds and the centre of its touch dock. */
  centerX: number;
  limitTop: number;
  limitBottom: number;
  /** A finger or pen can bring up a native menu on either side of the text. */
  byTouch: boolean;
};

type Quote = { text: string; prefix?: string };

type OpenMenu = Quote & (
  | { kind: 'context'; x: number; y: number }
  | { kind: 'selection'; anchor: SelectionAnchor }
);

/** The range selected right now, or null when nothing is. */
function readSelectedRange(): Range | null {
  const selection = window.getSelection();
  return selection && !selection.isCollapsed && selection.rangeCount > 0
    ? selection.getRangeAt(0).cloneRange()
    : null;
}

// Compared by position rather than by text: while a text field has focus,
// some browsers report the field's own selection as the selected text.
const isSameRange = (first: Range, second: Range): boolean => (
  first.startContainer === second.startContainer
  && first.startOffset === second.startOffset
  && first.endContainer === second.endContainer
  && first.endOffset === second.endOffset
);

/**
 * The selected text when it can be quoted: it starts in something the agent
 * said, inside this transcript. A selection that starts in the user's own turn
 * is not a quote of the agent, and one outside the transcript is not ours.
 */
function readQuotableSelection(container: HTMLElement): (Quote & { range: Range }) | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) {
    return null;
  }

  const range = selection.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) {
    return null;
  }

  const startElement = range.startContainer instanceof Element
    ? range.startContainer
    : range.startContainer.parentElement;
  const message = startElement?.closest('.chat-message');
  if (!message || message.classList.contains('user') || startElement?.closest('[data-quote-ignore="true"]')) {
    return null;
  }

  // Host cards opt in only their body. Never bind a mixed selection to one
  // card or include its controls when a selection handle slips past the body.
  const body = startElement?.closest('[data-quote-body]');
  if (message.closest('[data-quote-host]') && !body?.contains(range.endContainer)) {
    return null;
  }
  if (!message.contains(range.endContainer)
    && Array.from(container.querySelectorAll('[data-quote-host]')).some(host => range.intersectsNode(host))) {
    return null;
  }

  const text = selection.toString().trim();
  const prefix = startElement?.closest<HTMLElement>('[data-quote-prefix]')?.dataset.quotePrefix;
  return text ? { text, prefix, range } : null;
}

const isPointOnRange = (range: Range, clientX: number, clientY: number): boolean => (
  Array.from(range.getClientRects()).some((rect) => (
    clientX >= rect.left - SELECTION_HIT_SLOP_PX
    && clientX <= rect.right + SELECTION_HIT_SLOP_PX
    && clientY >= rect.top - SELECTION_HIT_SLOP_PX
    && clientY <= rect.bottom + SELECTION_HIT_SLOP_PX
  ))
);

/**
 * Where a selection is on screen, or null when there is nowhere to put a
 * toolbar for it: it has been scrolled out of the transcript, or the
 * transcript is not being shown at all.
 */
function readSelectionAnchor(range: Range, container: HTMLElement, byTouch: boolean): SelectionAnchor | null {
  const box = range.getBoundingClientRect();
  const limits = container.getBoundingClientRect();
  const isLaidOut = box.width > 0 || box.height > 0;
  if (!isLaidOut || box.bottom < limits.top || box.top > limits.bottom) {
    return null;
  }

  const firstLine = Array.from(range.getClientRects()).find((rect) => rect.width > 0 && rect.height > 0) ?? box;
  return {
    firstLineLeft: firstLine.left,
    firstLineTop: firstLine.top,
    bottom: box.bottom,
    centerX: (limits.left + limits.right) / 2,
    limitTop: limits.top,
    limitBottom: byTouch ? Math.min(limits.bottom, window.innerHeight) : limits.bottom,
    byTouch,
  };
}

const isSameAnchor = (first: SelectionAnchor, second: SelectionAnchor): boolean => (
  (Object.keys(first) as Array<keyof SelectionAnchor>).every((key) => first[key] === second[key])
);

/**
 * Rendered by chat's ChatMessagesPane: the actions offered on text selected in
 * a reply — quote it in this session, or in a new one.
 *
 * A toolbar appears for mouse, keyboard and touch selections. Right-clicking
 * the highlight opens the same actions in place of the browser's own menu.
 *
 * The browser's menu is only replaced for a right-click on text the user had
 * already selected. Everywhere else — no selection, a click beside it, the
 * user's own turns — it opens as usual, as it does with Shift held. On a
 * phone nothing of the system's is replaced: its selection bar keeps Copy and
 * the rest, and the toolbar docks at an edge of the transcript.
 */
export default function QuoteSelectionMenu({
  containerRef,
  onQuoteInReply,
  onQuoteInNewSession,
}: QuoteSelectionMenuProps) {
  const { t } = useTranslation('chat');
  // What is open and the text it acts on, or null while nothing is: the
  // selection toolbar, or the menu at a right-click. The text is
  // captured when it opens because the selection itself does not survive to
  // the click on an item in every browser.
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  // What was selected when the press that opens the menu began, or null when
  // no mouse press is behind it (the keyboard's menu key). macOS selects the
  // word under a right-click before the menu event arrives, so without this a
  // right-click on any plain word would look like a selection to quote.
  const contextPressRef = useRef<{ selectedRange: Range | null } | null>(null);
  // The kind of pointer last pressed anywhere. A finger's selection gets a
  // docked toolbar and never the right-click menu, which a long press
  // would otherwise open on top of the system's selection bar.
  const lastPointerTypeRef = useRef('mouse');
  // True while a mouse button is held outside the toolbar: the selection is
  // still being dragged out, and the toolbar waits for the release.
  const isSelectingWithMouseRef = useRef(false);
  // True from a press on the toolbar until shortly after it ends; see
  // TOOLBAR_PRESS_GRACE_MS.
  const isPressingToolbarRef = useRef(false);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // True while the pending sync is one asked for with no delay.
  const isImmediateSyncPendingRef = useRef(false);

  // The text of a selection whose toolbar or menu was dismissed with Escape,
  // until something else is selected. The selection itself outlives the
  // dismissal, and every later look at it (a scroll, a sync already on its
  // way) would otherwise bring the toolbar straight back.
  const dismissedTextRef = useRef<string | null>(null);

  const closeMenu = useCallback(() => setMenu(null), []);

  // Brings the toolbar in line with what is selected now: shown for a
  // quotable selection, moved when that selection has moved, gone otherwise.
  // An open right-click menu is left alone; it closes by its own rules.
  const syncSelectionToolbar = useCallback(() => {
    const container = containerRef.current;
    if (!container || isSelectingWithMouseRef.current || isPressingToolbarRef.current) {
      return;
    }

    const selected = readQuotableSelection(container);
    if (selected?.text !== dismissedTextRef.current) {
      dismissedTextRef.current = null;
    }
    const isDismissed = selected?.text === dismissedTextRef.current;
    const anchor = selected
      ? readSelectionAnchor(selected.range, container, lastPointerTypeRef.current !== 'mouse')
      : null;

    setMenu((current) => {
      if (current?.kind === 'context') {
        return current;
      }
      if (!selected || !anchor || isDismissed) {
        return null;
      }
      if (current && current.text === selected.text && current.prefix === selected.prefix && isSameAnchor(current.anchor, anchor)) {
        return current;
      }
      return { kind: 'selection', text: selected.text, prefix: selected.prefix, anchor };
    });
  }, [containerRef]);

  const scheduleToolbarSync = useCallback((delayMs: number) => {
    // A sync that is about to run is not pushed back by a later, slower one.
    // The browser can report the selection's last change just after the mouse
    // release that already asked for the toolbar, and waiting out the settle
    // delay again would show it a beat late for no reason: the pending sync
    // reads whatever is selected when it runs.
    if (settleTimerRef.current !== null && isImmediateSyncPendingRef.current && delayMs > 0) {
      return;
    }
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
    }
    isImmediateSyncPendingRef.current = delayMs === 0;
    settleTimerRef.current = setTimeout(() => {
      settleTimerRef.current = null;
      isImmediateSyncPendingRef.current = false;
      syncSelectionToolbar();
    }, delayMs);
  }, [syncSelectionToolbar]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return undefined;
    }

    const handlePointerDown = (event: PointerEvent) => {
      if (menuRef.current?.contains(event.target as Node)) {
        isPressingToolbarRef.current = true;
        return;
      }
      const pointerType = event.pointerType || 'mouse';
      lastPointerTypeRef.current = pointerType;
      isSelectingWithMouseRef.current = pointerType === 'mouse';
    };

    const handlePointerEnd = () => {
      if (isPressingToolbarRef.current) {
        // Held a little longer, so the click this press ends in still finds
        // the toolbar even if the tap cleared the selection on its way.
        setTimeout(() => {
          isPressingToolbarRef.current = false;
          syncSelectionToolbar();
        }, TOOLBAR_PRESS_GRACE_MS);
        return;
      }
      if (isSelectingWithMouseRef.current) {
        isSelectingWithMouseRef.current = false;
        // After the release has been applied to the selection, not before.
        scheduleToolbarSync(0);
      }
    };

    const handleSelectionChange = () => {
      if (isPressingToolbarRef.current) {
        return;
      }
      // A toolbar for text that is no longer what is selected goes at once;
      // the one for the new selection waits until it has stopped changing.
      const selected = readQuotableSelection(container);
      const selectedText = selected?.text;
      if (selectedText !== dismissedTextRef.current) {
        dismissedTextRef.current = null;
      }
      setMenu((current) => (
        current?.kind === 'selection' && (current.text !== selectedText || current.prefix !== selected?.prefix) ? null : current
      ));
      if (!isSelectingWithMouseRef.current) {
        scheduleToolbarSync(SELECTION_SETTLE_MS);
      }
    };

    // Recheck placement on scroll and hide the toolbar when the text leaves view.
    let scrollFrame: number | null = null;
    const handleReposition = () => {
      if (scrollFrame !== null) {
        return;
      }
      scrollFrame = window.requestAnimationFrame(() => {
        scrollFrame = null;
        syncSelectionToolbar();
      });
    };

    const handleMouseDown = (event: MouseEvent) => {
      // Ctrl-click is the other way macOS opens a context menu.
      const opensContextMenu = event.button === 2 || (event.button === 0 && event.ctrlKey);
      contextPressRef.current = opensContextMenu ? { selectedRange: readSelectedRange() } : null;
    };

    const handleContextMenu = (event: MouseEvent) => {
      const contextPress = contextPressRef.current;
      contextPressRef.current = null;
      // A long press is how a phone asks for this event, and what it wants is
      // the system's selection bar.
      if (event.shiftKey || lastPointerTypeRef.current !== 'mouse') {
        return;
      }

      const selected = readQuotableSelection(container);
      if (!selected) {
        return;
      }
      if (contextPress) {
        const wasSelectedBeforePress = contextPress.selectedRange !== null
          && isSameRange(contextPress.selectedRange, selected.range);
        if (!wasSelectedBeforePress || !isPointOnRange(selected.range, event.clientX, event.clientY)) {
          return;
        }
      }

      event.preventDefault();
      setMenu({ kind: 'context', text: selected.text, prefix: selected.prefix, x: event.clientX, y: event.clientY });
    };

    // Capture phase: a press has to be read before the browser acts on it.
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('pointerup', handlePointerEnd, true);
    document.addEventListener('pointercancel', handlePointerEnd, true);
    document.addEventListener('selectionchange', handleSelectionChange);
    container.addEventListener('scroll', handleReposition, { passive: true });
    window.addEventListener('resize', handleReposition);
    container.addEventListener('mousedown', handleMouseDown, true);
    container.addEventListener('contextmenu', handleContextMenu);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('pointerup', handlePointerEnd, true);
      document.removeEventListener('pointercancel', handlePointerEnd, true);
      document.removeEventListener('selectionchange', handleSelectionChange);
      container.removeEventListener('scroll', handleReposition);
      window.removeEventListener('resize', handleReposition);
      container.removeEventListener('mousedown', handleMouseDown, true);
      container.removeEventListener('contextmenu', handleContextMenu);
      if (scrollFrame !== null) {
        window.cancelAnimationFrame(scrollFrame);
      }
      if (settleTimerRef.current !== null) {
        clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
        isImmediateSyncPendingRef.current = false;
      }
    };
  }, [containerRef, scheduleToolbarSync, syncSelectionToolbar]);

  const openKind = menu?.kind;
  const openText = menu?.text;
  useEffect(() => {
    if (!openKind) {
      return undefined;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        dismissedTextRef.current = openText ?? null;
        closeMenu();
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
        return;
      }

      const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
      if (items.length === 0) {
        return;
      }
      event.preventDefault();
      const currentIndex = items.indexOf(document.activeElement as HTMLElement);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      // From outside the menu, Down lands on the first item and Up on the last.
      const nextIndex = currentIndex < 0
        ? (step === 1 ? 0 : items.length - 1)
        : (currentIndex + step + items.length) % items.length;
      items[nextIndex].focus();
    };

    document.addEventListener('keydown', handleKeyDown);
    // The toolbar needs nothing more: it comes and goes with its selection.
    if (openKind !== 'context') {
      return () => document.removeEventListener('keydown', handleKeyDown);
    }

    const handleOutsideMouseDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) {
        closeMenu();
      }
    };

    // Scrolling away dismisses the menu, but only when the user does it: the
    // transcript also scrolls by itself while a reply streams in, and closing
    // on every `scroll` would take the menu away before it could be used.
    document.addEventListener('mousedown', handleOutsideMouseDown);
    document.addEventListener('wheel', closeMenu, { passive: true });
    document.addEventListener('touchmove', closeMenu, { passive: true });
    window.addEventListener('resize', closeMenu);
    window.addEventListener('blur', closeMenu);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleOutsideMouseDown);
      document.removeEventListener('wheel', closeMenu);
      document.removeEventListener('touchmove', closeMenu);
      window.removeEventListener('resize', closeMenu);
      window.removeEventListener('blur', closeMenu);
    };
  }, [closeMenu, openKind, openText]);

  // Measure before paint to account for buttons wrapping onto a second row.
  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!menu || !element) {
      return;
    }
    const { width, height } = element.getBoundingClientRect();

    let left: number;
    let top: number;
    if (menu.kind === 'context') {
      left = menu.x;
      top = menu.y;
    } else {
      const { anchor } = menu;
      const highestTop = Math.max(anchor.limitTop, VIEWPORT_PADDING_PX);
      const lowestTop = anchor.limitBottom - height - VIEWPORT_PADDING_PX;
      if (anchor.byTouch) {
        // Native menus can open above or below the text. Prefer the thumb-side
        // dock, even for a long selection that reaches both edges.
        const overlapsBottom = anchor.bottom + TOUCH_SELECTION_MARGIN_PX > lowestTop;
        const clearsTop = highestTop + height + TOUCH_SELECTION_MARGIN_PX < anchor.firstLineTop;
        left = anchor.centerX - width / 2;
        top = overlapsBottom && clearsTop ? highestTop : lowestTop;
      } else {
        const topAbove = anchor.firstLineTop - height - TOOLBAR_GAP_PX;
        left = anchor.firstLineLeft;
        top = topAbove >= highestTop ? topAbove : Math.min(anchor.bottom + TOOLBAR_GAP_PX, lowestTop);
      }
    }

    left = Math.min(left, window.innerWidth - width - VIEWPORT_PADDING_PX);
    top = Math.min(top, window.innerHeight - height - VIEWPORT_PADDING_PX);
    element.style.left = `${Math.max(VIEWPORT_PADDING_PX, left)}px`;
    element.style.top = `${Math.max(VIEWPORT_PADDING_PX, top)}px`;
  }, [menu]);

  if (!menu) {
    return null;
  }

  const runAndClose = (action: MenuAction) => () => {
    action.onSelect();
    isPressingToolbarRef.current = false;
    closeMenu();
  };

  // The quote is in the composer now; leaving its source highlighted would
  // read as if something were still selected for the next action.
  const quoteAndClearSelection = (quote: (selectedText: string) => void) => () => {
    quote(menu.text);
    window.getSelection()?.removeAllRanges();
  };

  const quoteActions: MenuAction[] = [
    {
      key: 'reply',
      label: t('quote.reply'),
      icon: TextQuoteIcon,
      onSelect: quoteAndClearSelection(text => menu.prefix ? onQuoteInReply(text, menu.prefix) : onQuoteInReply(text)),
    },
    ...(onQuoteInNewSession ? [{
      key: 'newSession',
      label: t('quote.replyInNewSession'),
      icon: MessageSquarePlusIcon,
      onSelect: quoteAndClearSelection(onQuoteInNewSession),
    }] : []),
  ];

  if (menu.kind === 'selection') {
    return createPortal(
      <div
        ref={menuRef}
        role="toolbar"
        aria-label={t('quote.menuLabel')}
        style={{ position: 'fixed', left: 0, top: 0, zIndex: 9999 }}
        // Wraps onto a second row rather than run off a narrow screen.
        className="animate-in fade-in-0 zoom-in-95 flex max-w-[calc(100vw-16px)] flex-wrap items-center gap-0.5 rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-lg"
        // Keeps the selection highlighted while a button is being pressed.
        onMouseDown={(event) => event.preventDefault()}
      >
        {quoteActions.map((action) => (
          <button
            key={action.key}
            type="button"
            onClick={runAndClose(action)}
            className="flex items-center gap-2 whitespace-nowrap rounded-lg px-3 py-1.5 text-sm transition-colors hover:bg-accent focus:bg-accent focus:outline-none"
          >
            <action.icon className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
            <span>{action.label}</span>
          </button>
        ))}
      </div>,
      document.body,
    );
  }

  const menuActions: MenuAction[] = [
    ...quoteActions,
    {
      // The browser's menu, which this one stands in for, is where Copy lives.
      key: 'copy',
      label: t('quote.copy'),
      icon: CopyIcon,
      onSelect: () => {
        void copyTextToClipboard(menu.text);
      },
      showDividerBefore: true,
    },
  ];

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={t('quote.menuLabel')}
      style={{ position: 'fixed', left: 0, top: 0, zIndex: 9999 }}
      className="animate-in fade-in-0 zoom-in-95 min-w-[200px] rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      // Keeps the selection highlighted while an item is being clicked.
      onMouseDown={(event) => event.preventDefault()}
      onContextMenu={(event) => event.preventDefault()}
    >
      {menuActions.map((action) => (
        <div key={action.key}>
          {action.showDividerBefore && <div className="mx-2 my-1 h-px bg-border" />}
          <button
            type="button"
            role="menuitem"
            onClick={runAndClose(action)}
            className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-accent focus:bg-accent focus:outline-none"
          >
            <action.icon className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
            <span className="flex-1">{action.label}</span>
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}
