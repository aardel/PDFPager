import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  X, ChevronUp, ChevronDown, CaseSensitive, AlignLeft, AlignCenter, AlignRight,
  ArrowLeft, ArrowRight, ArrowUp, ArrowDown, Undo2, TriangleAlert, Info,
} from 'lucide-react';
import { ProcessedPage } from '../utils/pdfProcessor';
import {
  findText, primeSystemFonts, cleanFontName, TextMatch, TextReplacement, EditResult,
} from '../utils/pdfTextEngine';
import type { PreviewOverlay } from './TextOverlay';

interface FindReplacePanelProps {
  /** The untouched source PDF: matches are measured on it, before any bake step */
  sourceBuffer: ArrayBuffer;
  pages: ProcessedPage[];
  /** Every replacement in the document, each carrying its page's current pageIndex */
  replacements: TextReplacement[];
  editResults: Record<string, EditResult>;
  error: string;
  onAdd: (items: TextReplacement[]) => void;
  onPatch: (id: string, change: Partial<TextReplacement>) => void;
  onNudge: (id: string, dx: number, dy: number) => void;
  onRemove: (id: string) => void;
  onClear: () => void;
  selectedEditId: string | null;
  onSelectEdit: (id: string | null) => void;
  onOverlays: (overlays: PreviewOverlay[]) => void;
  onGoToPage: (pageIndex: number) => void;
  onClose: () => void;
}

const NUDGE = 0.5;
const intersects = (a: number[], b: number[]) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
const fmt = (v: number) => (v > 0 ? '+' : '') + (+v.toFixed(1));
const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** Replacement text field that commits after a pause, so typing does not re-bake the PDF per keystroke. */
const ReplacementInput: React.FC<{ value: string; onCommit: (v: string) => void }> = ({ value, onCommit }) => {
  const [draft, setDraft] = useState(value);
  const committed = useRef(value);
  useEffect(() => {
    if (value !== committed.current) { committed.current = value; setDraft(value); }
  }, [value]);
  useEffect(() => {
    if (draft === committed.current) return;
    const timer = setTimeout(() => { committed.current = draft; onCommit(draft); }, 400);
    return () => clearTimeout(timer);
  }, [draft]);
  return (
    <input
      type="text"
      className="fr-new"
      value={draft}
      placeholder="(text removed)"
      onChange={e => setDraft(e.target.value)}
    />
  );
};

export const FindReplacePanel: React.FC<FindReplacePanelProps> = ({
  sourceBuffer, pages, replacements, editResults, error,
  onAdd, onPatch, onNudge, onRemove, onClear,
  selectedEditId, onSelectEdit, onOverlays, onGoToPage, onClose,
}) => {
  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [found, setFound] = useState<TextMatch[]>([]);
  const [hasText, setHasText] = useState<boolean | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [current, setCurrent] = useState(0);
  const findRef = useRef<HTMLInputElement>(null);

  useEffect(() => { findRef.current?.focus(); }, []);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const res = await findText(sourceBuffer, query, { matchCase });
        if (cancelled) return;
        setFound(res.matches);
        setHasText(res.hasText);
        setTruncated(res.truncated);
        setSearchError('');
        setCurrent(0);
      } catch (err: any) {
        if (!cancelled) setSearchError(err?.message || 'Could not read the text of this PDF.');
      }
    }, query ? 200 : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [sourceBuffer, query, matchCase]);

  // Display position of each source page; deleted pages are left out
  const pageOrder = useMemo(() => {
    const map = new Map<number, number>();
    pages.forEach((p, i) => { if (!p.isDeleted) map.set(p.pageIndex, i); });
    return map;
  }, [pages]);

  // Text that has already been replaced is no longer offered as a match
  const matches = useMemo(() => found
    .filter(m => pageOrder.has(m.pageIndex)
      && !replacements.some(e => e.pageIndex === m.pageIndex && intersects(e.rect, m.rect)))
    .map((m, i) => ({ m, i }))
    .sort((a, b) => pageOrder.get(a.m.pageIndex)! - pageOrder.get(b.m.pageIndex)! || a.i - b.i)
    .map(x => x.m), [found, replacements, pageOrder]);

  const cur = Math.min(current, Math.max(matches.length - 1, 0));
  const currentMatch = matches[cur];
  const currentKey = currentMatch ? `${currentMatch.pageIndex}:${currentMatch.rect.join(',')}` : '';

  useEffect(() => {
    if (currentMatch) onGoToPage(currentMatch.pageIndex);
  }, [currentKey]);

  const sortedEdits = useMemo(() => [...replacements].sort((a, b) =>
    (pageOrder.get(a.pageIndex) ?? 1e9) - (pageOrder.get(b.pageIndex) ?? 1e9)
    || a.rect[1] - b.rect[1] || a.rect[0] - b.rect[0]), [replacements, pageOrder]);

  useEffect(() => {
    const overlays: PreviewOverlay[] = matches.map((m, i) => ({
      id: `match-${i}`,
      pageIndex: m.pageIndex,
      rect: m.rect,
      pageW: m.pageW,
      pageH: m.pageH,
      kind: i === cur ? 'match-current' : 'match',
    }));
    for (const e of replacements) {
      const r = editResults[e.id]?.rect ?? e.rect;
      overlays.push({
        id: e.id,
        pageIndex: e.pageIndex,
        rect: [r[0] + e.dx, r[1] + e.dy, r[2] + e.dx, r[3] + e.dy],
        pageW: e.pageW,
        pageH: e.pageH,
        kind: e.id === selectedEditId ? 'edit-selected' : 'edit',
        draggable: true,
      });
    }
    onOverlays(overlays);
  }, [matches, cur, replacements, editResults, selectedEditId]);

  useEffect(() => () => onOverlays([]), []);

  const toReplacement = (m: TextMatch): TextReplacement => ({
    ...m, id: newId(), replacement, dx: 0, dy: 0, align: 'left', squeeze: false,
  });

  const replaceCurrent = () => {
    if (!currentMatch) return;
    primeSystemFonts();
    const item = toReplacement(currentMatch);
    onAdd([item]);
    onSelectEdit(item.id);
  };

  const replaceAll = () => {
    if (!matches.length) return;
    primeSystemFonts();
    onAdd(matches.map(toReplacement));
    onSelectEdit(null);
  };

  const step = (delta: number) => {
    if (!matches.length) return;
    setCurrent((cur + delta + matches.length) % matches.length);
  };

  const selectEdit = (e: TextReplacement) => {
    onSelectEdit(e.id);
    onGoToPage(e.pageIndex);
  };

  return (
    <aside className="fr-panel">
      <div className="fr-header">
        <span style={{ fontWeight: 600, fontSize: 13 }}>Find &amp; Replace</span>
        <button type="button" className="btn-icon btn-sm" onClick={onClose} title="Close">
          <X size={14} />
        </button>
      </div>

      <div className="fr-search">
        <div className="fr-row">
          <input
            ref={findRef}
            type="text"
            placeholder="Find in document…"
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') step(e.shiftKey ? -1 : 1);
              if (e.key === 'Escape') onClose();
            }}
          />
          <button
            type="button"
            className={`btn-icon btn-sm${matchCase ? ' active' : ''}`}
            title="Match case"
            onClick={() => setMatchCase(v => !v)}
          >
            <CaseSensitive size={15} />
          </button>
        </div>
        <div className="fr-row">
          <input
            type="text"
            placeholder="Replace with…"
            value={replacement}
            onChange={e => setReplacement(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') replaceCurrent();
              if (e.key === 'Escape') onClose();
            }}
          />
        </div>

        <div className="fr-row fr-status">
          <span className="fr-count">
            {!query ? 'Type to search'
              : matches.length ? `${cur + 1} of ${matches.length}${truncated ? '+' : ''}`
              : 'No matches'}
          </span>
          <button type="button" className="btn-icon btn-sm" title="Previous match (Shift+Enter)" disabled={matches.length < 2} onClick={() => step(-1)}>
            <ChevronUp size={14} />
          </button>
          <button type="button" className="btn-icon btn-sm" title="Next match (Enter)" disabled={matches.length < 2} onClick={() => step(1)}>
            <ChevronDown size={14} />
          </button>
        </div>

        {currentMatch && (
          <div className="fr-context">
            {currentMatch.context.before}<mark>{currentMatch.text}</mark>{currentMatch.context.after}
          </div>
        )}

        <div className="fr-row">
          <button type="button" className="btn btn-secondary btn-sm" style={{ flex: 1, justifyContent: 'center' }} disabled={!currentMatch} onClick={replaceCurrent}>
            Replace
          </button>
          <button type="button" className="btn btn-primary btn-sm" style={{ flex: 1, justifyContent: 'center' }} disabled={!matches.length} onClick={replaceAll}>
            Replace all{matches.length ? ` (${matches.length})` : ''}
          </button>
        </div>

        {hasText === false && (
          <div className="fr-note">
            <Info size={13} />
            <span>This PDF has no editable text. Scanned pages are images, so there is nothing to find or replace.</span>
          </div>
        )}
        {(searchError || error) && (
          <div className="fr-note warn">
            <TriangleAlert size={13} />
            <span>{searchError || error}</span>
          </div>
        )}
      </div>

      <div className="fr-edits-header">
        <span className="settings-section-title" style={{ margin: 0 }}>
          Replacements{replacements.length ? ` (${replacements.length})` : ''}
        </span>
        <span style={{ flex: 1 }} />
        {replacements.length > 0 && (
          <button type="button" className="btn-ghost btn-sm" style={{ fontSize: 11, padding: '2px 6px' }}
            onClick={() => { onClear(); onSelectEdit(null); }}>
            Undo all
          </button>
        )}
      </div>

      <div className="fr-edits">
        {replacements.length === 0 && (
          <p className="fr-empty">Replaced text appears here. Select one to move it into place if it no longer fits.</p>
        )}
        {sortedEdits.map(e => {
          const res = editResults[e.id];
          const selected = e.id === selectedEditId;
          const pageNo = pageOrder.get(e.pageIndex);
          const overflow = res ? res.overflow : 0;
          return (
            <div
              key={e.id}
              className={`fr-edit${selected ? ' selected' : ''}`}
              tabIndex={0}
              onClick={() => selectEdit(e)}
              onKeyDown={ev => {
                if ((ev.target as HTMLElement).tagName === 'INPUT') return;
                const k = ev.shiftKey ? NUDGE * 10 : NUDGE;
                const d: Record<string, [number, number]> = {
                  ArrowLeft: [-k, 0], ArrowRight: [k, 0], ArrowUp: [0, -k], ArrowDown: [0, k],
                };
                if (d[ev.key]) {
                  ev.preventDefault();
                  ev.stopPropagation();
                  onNudge(e.id, d[ev.key][0], d[ev.key][1]);
                }
              }}
            >
              <div className="fr-edit-top">
                <span className="fr-page-chip">{pageNo !== undefined ? `p.${pageNo + 1}` : 'deleted'}</span>
                <span className="fr-old" title={e.text}>{e.text}</span>
                <button type="button" className="btn-icon btn-sm" title="Undo this replacement"
                  onClick={ev => { ev.stopPropagation(); onRemove(e.id); if (selected) onSelectEdit(null); }}>
                  <Undo2 size={13} />
                </button>
              </div>
              <ReplacementInput value={e.replacement} onCommit={v => onPatch(e.id, { replacement: v })} />
              <div className="fr-meta">
                <span className="fr-swatch" style={{ background: e.cssColor }} />
                <span>{cleanFontName(e.fontName)} · {+e.size.toFixed(1)} pt</span>
              </div>
              {res?.fontMode === 'substitute' && (
                <div className="fr-badge warn">
                  <TriangleAlert size={11} />
                  <span>Font replaced by {res.fontLabel}: the PDF's font has no “{res.missing}”</span>
                </div>
              )}
              {overflow > 0.5 && (
                <div className="fr-badge warn">
                  <TriangleAlert size={11} />
                  <span>{+overflow.toFixed(1)} pt wider than the original</span>
                </div>
              )}

              {selected && (
                <div className="fr-controls" onClick={ev => ev.stopPropagation()}>
                  <div className="fr-control-row">
                    <span className="fr-label">Anchor</span>
                    <div className="fr-seg">
                      {([['left', AlignLeft], ['center', AlignCenter], ['right', AlignRight]] as const).map(([a, Icon]) => (
                        <button key={a} type="button" className={e.align === a ? 'on' : ''} title={`Keep the ${a} edge in place`}
                          onClick={() => onPatch(e.id, { align: a })}>
                          <Icon size={13} />
                        </button>
                      ))}
                    </div>
                    <button type="button" className={`fr-toggle${e.squeeze ? ' on' : ''}`}
                      title="Narrow the letters so the text fits the original width"
                      onClick={() => onPatch(e.id, { squeeze: !e.squeeze })}>
                      Fit width
                    </button>
                  </div>
                  <div className="fr-control-row">
                    <span className="fr-label">Nudge</span>
                    <div className="fr-seg">
                      <button type="button" title="Left (←)" onClick={() => onNudge(e.id, -NUDGE, 0)}><ArrowLeft size={13} /></button>
                      <button type="button" title="Right (→)" onClick={() => onNudge(e.id, NUDGE, 0)}><ArrowRight size={13} /></button>
                      <button type="button" title="Up (↑)" onClick={() => onNudge(e.id, 0, -NUDGE)}><ArrowUp size={13} /></button>
                      <button type="button" title="Down (↓)" onClick={() => onNudge(e.id, 0, NUDGE)}><ArrowDown size={13} /></button>
                    </div>
                    <span className="fr-offset">{fmt(e.dx)}, {fmt(e.dy)} pt</span>
                    {(e.dx !== 0 || e.dy !== 0) && (
                      <button type="button" className="btn-ghost btn-sm" style={{ fontSize: 11, padding: '2px 6px' }}
                        onClick={() => onPatch(e.id, { dx: 0, dy: 0 })}>
                        Reset
                      </button>
                    )}
                  </div>
                  <p className="fr-hint">Drag the box on the page, or use the arrow keys (Shift for bigger steps).</p>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
};
