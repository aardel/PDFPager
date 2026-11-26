import React, { useRef, useState } from 'react';

/** A highlight box drawn over a previewed page; rect is in page points with a top-left origin. */
export interface PreviewOverlay {
  id: string;
  pageIndex: number;
  rect: [number, number, number, number];
  pageW: number;
  pageH: number;
  kind: 'match' | 'match-current' | 'edit' | 'edit-selected';
  draggable?: boolean;
}

interface OverlayBoxProps {
  overlay: PreviewOverlay;
  /** The user's rotation of the page, in degrees */
  rotation: number;
  /** Displayed width of the (rotated) page in CSS pixels */
  displayW: number;
  onClick?: (id: string) => void;
  onMove?: (id: string, dxPts: number, dyPts: number) => void;
}

export const OverlayBox: React.FC<OverlayBoxProps> = ({ overlay, rotation, displayW, onClick, onMove }) => {
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const { pageW, pageH, rect } = overlay;
  const r = ((rotation % 360) + 360) % 360;
  const scale = displayW / (r % 180 === 0 ? pageW : pageH);
  const map = (x: number, y: number): [number, number] =>
    r === 90 ? [pageH - y, x] : r === 180 ? [pageW - x, pageH - y] : r === 270 ? [y, pageW - x] : [x, y];
  const [ax, ay] = map(rect[0], rect[1]);
  const [bx, by] = map(rect[2], rect[3]);
  const pad = 1.5;

  return (
    <div
      className={`text-overlay ${overlay.kind}${overlay.draggable ? ' draggable' : ''}${drag ? ' dragging' : ''}`}
      style={{
        left: Math.min(ax, bx) * scale - pad,
        top: Math.min(ay, by) * scale - pad,
        width: Math.abs(bx - ax) * scale + pad * 2,
        height: Math.abs(by - ay) * scale + pad * 2,
        transform: drag ? `translate(${drag.x}px, ${drag.y}px)` : undefined,
      }}
      title={overlay.draggable ? 'Drag to reposition' : undefined}
      onPointerDown={e => {
        if (!overlay.draggable) return;
        e.stopPropagation();
        start.current = { x: e.clientX, y: e.clientY };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        if (!start.current) return;
        setDrag({ x: e.clientX - start.current.x, y: e.clientY - start.current.y });
      }}
      onPointerUp={e => {
        if (!start.current) return;
        const sx = e.clientX - start.current.x;
        const sy = e.clientY - start.current.y;
        start.current = null;
        setDrag(null);
        if (Math.hypot(sx, sy) > 2) {
          // Screen delta back to unrotated page points
          const [dx, dy] = r === 90 ? [sy, -sx] : r === 180 ? [-sx, -sy] : r === 270 ? [-sy, sx] : [sx, sy];
          onMove?.(overlay.id, dx / scale, dy / scale);
        } else {
          onClick?.(overlay.id);
        }
      }}
    />
  );
};
