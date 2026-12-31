import {
  type ComponentPropsWithRef,
  type DragEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { type SideTab, sideContentId, sideTabId } from '../components/SidePanel.js';

/** Below this, three columns leave the preview too little room to judge a frame by. */
const narrow = window.matchMedia('(max-width: 999px)');

function subscribe(onChange: () => void): () => void {
  narrow.addEventListener('change', onChange);
  return () => narrow.removeEventListener('change', onChange);
}

/**
 * Which tab of the side panel shows. In a narrow window the detail pane is one of
 * them: it opens on a selection, and with nothing left to show the panel goes back
 * to its last tab. In a wide one the pane has a column of its own.
 */
export function useSideTabs({ hasDetail, hasError }: { hasDetail: boolean; hasError: boolean }): {
  isNarrow: boolean;
  current: SideTab;
  isDetailHidden: boolean;
  open: (tab: SideTab) => void;
  /** Call on every new selection, so the pane shows it. */
  openDetail: () => void;
  detailProps: ComponentPropsWithRef<'div'>;
} {
  const isNarrow = useSyncExternalStore(subscribe, () => narrow.matches);
  const [listTab, setListTab] = useState<Exclude<SideTab, 'selected'>>('media');
  const [isDetailOpen, setIsDetailOpen] = useState(false);
  const [isErrorOpen, setIsErrorOpen] = useState(false);
  const detailRef = useRef<HTMLDivElement>(null);

  const isDetailShown = isErrorOpen || (isDetailOpen && hasDetail);
  const current: SideTab = isNarrow && isDetailShown ? 'selected' : listTab;
  const isDetailHidden = isNarrow && !isDetailShown;

  // A wide window always shows the pane, so a narrow one starts with it open.
  useEffect(() => {
    if (!isNarrow) setIsDetailOpen(true);
  }, [isNarrow]);

  // Shown while it lasts, then the panel is back where it was.
  useEffect(() => setIsErrorOpen(hasError), [hasError]);

  // A hidden player would keep playing with no controls to stop it.
  useEffect(() => {
    if (isDetailHidden) detailRef.current?.querySelector('video')?.pause();
  }, [isDetailHidden]);

  // The button that opened a tab can be in the one it hides. Its focus would be
  // lost, so the new tab gets it.
  useLayoutEffect(() => {
    if (document.activeElement?.getClientRects().length === 0) {
      document.getElementById(sideTabId(current))?.focus();
    }
  }, [current]);

  // A window that grows wide drops the "Selected" tab. Read before it does.
  const isDetailTabFocused = document.activeElement?.id === sideTabId('selected');
  useLayoutEffect(() => {
    if (!isNarrow && isDetailTabFocused) detailRef.current?.focus();
  }, [isNarrow, isDetailTabFocused]);

  function open(tab: SideTab) {
    if (isNarrow) setIsDetailOpen(tab === 'selected');
    setIsErrorOpen(false);
    if (tab !== 'selected') setListTab(tab);
  }

  const detailProps: ComponentPropsWithRef<'div'> = {
    ref: detailRef,
    hidden: isDetailHidden,
    tabIndex: -1,
  };
  if (isNarrow) {
    detailProps.role = 'tabpanel';
    detailProps.id = sideContentId('selected');
    detailProps['aria-labelledby'] = sideTabId('selected');
    // The media tab under it takes the drop.
    detailProps.onDragEnter = (e: DragEvent) => {
      if (e.dataTransfer.types.includes('Files')) open('media');
    };
  }

  return {
    isNarrow,
    current,
    isDetailHidden,
    open,
    openDetail: () => setIsDetailOpen(true),
    detailProps,
  };
}
