import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  X, ChevronUp, ChevronDown, ChevronRight, CaseSensitive, AlignLeft, AlignCenter, AlignRight,
  ArrowLeft, ArrowRight, ArrowUp, ArrowDown, Undo2, TriangleAlert, Info,
} from 'lucide-react';
import { ProcessedPage } from '../utils/pdfProcessor';
import {
  findText, primeSystemFonts, cleanFontName, TextMatch, TextReplacement, EditResult, FontReport,
} from '../utils/pdfTextEngine';
import type { PreviewOverlay } from './TextOverlay';

interface FindReplacePanelProps {
  /** The untouched source PDF: matches are measured on it, before any bake step */
  sourceBuffer: ArrayBuffer;
  pages: ProcessedPage[];
  /** Every replacement in the document, each carrying its page's current pageIndex */
  replacements: TextReplacement[];
  editResults: Record<string, EditResult>;
  /** Fonts used by the document and whether a full copy could be fetched; null while still checking */
  fontReport: FontReport[] | null;
  error: string;
  onAdd: (items: TextReplacement[]) => void;
  /** Each call is one undo step, whether it touches one replacement or a whole group */
  onPatch: (ids: string[], change: Partial<TextReplacement>) => void;
  onNudge: (ids: string[], dx: number, dy: number) => void;
  onRemove: (ids: string[]) => void;
  onClear: () => void;
  selectedEditId: string | null;
  selectedGroupId: string | null;
  /** Selects a single replacement, a whole group, or (both null) nothing */
  onSelect: (editId: string | null, groupId: string | null) => void;
  onOverlays: (overlays: PreviewOverlay[]) => void;
  onGoToPage: (pageIndex: number) => void;
  onClose: () => void;
}

const NUDGE = 0.5;
const intersects = (a: number[], b: number[]) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
const fmt = (v: number) => (v > 0 ? '+' : '') + (+v.toFixed(1));
const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
/** Replacements made before grouping existed have no group and stand alone. */
export const groupKeyOf = (r: TextReplacement) => r.group ?? r.id;
/** The shared value of a field across a group, or undefined when members differ. */
function common<T>(items: TextReplacement[], pick: (r: TextReplacement) => T): T | undefined {
  const first = pick(items[0]);
  return items.every(r => pick(r) === first) ? first : undefined;
}

/** Replacement text field that commits after a pause, so typing does not re-bake the PDF per keystroke. */
const ReplacementInput: React.FC<{ value: string; placeholder: string; onCommit: (v: string) => void }> = ({ value, placeholder, onCommit }) => {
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
      placeholder={placeholder}
      onClick={e => e.stopPropagation()}
      onChange={e => setDraft(e.target.value)}
    />
  );
};

interface AdjustControlsProps {
  align: TextReplacement['align'] | undefined;
  squeeze: boolean;
  dx: number | undefined;
  dy: number | undefined;
  moved: boolean;
  hint: string;
  onAlign: (a: TextReplacement['align']) => void;
  onSqueeze: (on: boolean) => void;
  onNudge: (dx: number, dy: number) => void;
  onReset: () => void;
}

/** Anchor / fit / nudge controls, shared by a single replacement and a whole group. */
const AdjustControls: React.FC<AdjustControlsProps> = ({
  align, squeeze, dx, dy, moved, hint, onAlign, onSqueeze, onNudge, onReset,
}) => (
  <div className="fr-controls" onClick={ev => ev.stopPropagation()}>
    <div className="fr-control-row">
      <span className="fr-label">Anchor</span>
      <div className="fr-seg">
        {([['left', AlignLeft], ['center', AlignCenter], ['right', AlignRight]] as const).map(([a, Icon]) => (
          <button key={a} type="button" className={align === a ? 'on' : ''} title={`Keep the ${a} edge in place`}
            onClick={() => onAlign(a)}>
            <Icon size={13} />
          </button>
        ))}
      </div>
      <button type="button" className={`fr-toggle${squeeze ? ' on' : ''}`}
        title="Narrow the letters so the text fits the original width"
        onClick={() => onSqueeze(!squeeze)}>
        Fit width
      </button>
    </div>
    <div className="fr-control-row">
      <span className="fr-label">Nudge</span>
      <div className="fr-seg">
        <button type="button" title="Left (←)" onClick={() => onNudge(-NUDGE, 0)}><ArrowLeft size={13} /></button>
        <button type="button" title="Right (→)" onClick={() => onNudge(NUDGE, 0)}><ArrowRight size={13} /></button>
        <button type="button" title="Up (↑)" onClick={() => onNudge(0, -NUDGE)}><ArrowUp size={13} /></button>
        <button type="button" title="Down (↓)" onClick={() => onNudge(0, NUDGE)}><ArrowDown size={13} /></button>
      </div>
      <span className="fr-offset">
        {dx === undefined || dy === undefined ? 'mixed offsets' : `${fmt(dx)}, ${fmt(dy)} pt`}
      </span>
      {moved && (
        <button type="button" className="btn-ghost btn-sm" style={{ fontSize: 11, padding: '2px 6px' }} onClick={onReset}>
          Reset
        </button>
      )}
    </div>
    <p className="fr-hint">{hint}</p>
  </div>
);

const arrowDelta = (ev: React.KeyboardEvent): [number, number] | null => {
  if ((ev.target as HTMLElement).tagName === 'INPUT') return null;
  const k = ev.shiftKey ? NUDGE * 10 : NUDGE;
  const d: Record<string, [number, number]> = {
    ArrowLeft: [-k, 0], ArrowRight: [k, 0], ArrowUp: [0, -k], ArrowDown: [0, k],
  };
  return d[ev.key] ?? null;
};

export const FindReplacePanel: React.FC<FindReplacePanelProps> = ({
  sourceBuffer, pages, replacements, editResults, fontReport, error,
  onAdd, onPatch, onNudge, onRemove, onClear,
  selectedEditId, selectedGroupId, onSelect, onOverlays, onGoToPage, onClose,
}) => {
  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [found, setFound] = useState<TextMatch[]>([]);
  const [hasText, setHasText] = useState<boolean | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [current, setCurrent] = useState(0);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [showFonts, setShowFonts] = useState(false);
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

  // One group per search: everything replaced by the same find/replace pair sits together
  const groups = useMemo(() => {
    const sorted = [...replacements].sort((a, b) =>
      (pageOrder.get(a.pageIndex) ?? 1e9) - (pageOrder.get(b.pageIndex) ?? 1e9)
      || a.rect[1] - b.rect[1] || a.rect[0] - b.rect[0]);
    const byKey = new Map<string, TextReplacement[]>();
    for (const r of sorted) {
      const k = groupKeyOf(r);
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k)!.push(r);
    }
    return [...byKey].map(([key, items]) => ({ key, items }));
  }, [replacements, pageOrder]);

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
      const selected = e.id === selectedEditId || (selectedGroupId !== null && groupKeyOf(e) === selectedGroupId);
      overlays.push({
        id: e.id,
        pageIndex: e.pageIndex,
        rect: [r[0] + e.dx, r[1] + e.dy, r[2] + e.dx, r[3] + e.dy],
        pageW: e.pageW,
        pageH: e.pageH,
        kind: selected ? 'edit-selected' : 'edit',
        draggable: true,
      });
    }
    onOverlays(overlays);
  }, [matches, cur, replacements, editResults, selectedEditId, selectedGroupId]);

  useEffect(() => () => onOverlays([]), []);

  // The group this search belongs to: an earlier replacement made by the same find/replace pair
  const sameFind = (a: string, b: string) => (matchCase ? a === b : a.toLowerCase() === b.toLowerCase());
  const existingGroupMember = () =>
    replacements.find(r => r.find !== undefined && sameFind(r.find, query) && r.replacement === replacement);

  const buildItems = (ms: TextMatch[]): { items: TextReplacement[]; group: string } => {
    const peer = existingGroupMember();
    const group = peer ? groupKeyOf(peer) : newId();
    const items = ms.map(m => ({
      ...m, id: newId(), group, find: query, replacement,
      // Joining a group that was already positioned: start where the rest of the group sits
      dx: peer?.dx ?? 0, dy: peer?.dy ?? 0, align: peer?.align ?? 'left' as const, squeeze: peer?.squeeze ?? false,
    }));
    return { items, group };
  };

  const replaceCurrent = () => {
    if (!currentMatch) return;
    primeSystemFonts();
    const { items, group } = buildItems([currentMatch]);
    const joined = replacements.some(r => groupKeyOf(r) === group);
    onAdd(items);
    // A lone replacement is selected on its own; one that joined others selects its group
    if (joined) onSelect(null, group);
    else onSelect(items[0].id, null);
  };

  const replaceAll = () => {
    if (!matches.length) return;
    primeSystemFonts();
    const { items, group } = buildItems(matches);
    const asGroup = items.length > 1 || replacements.some(r => groupKeyOf(r) === group);
    onAdd(items);
    if (asGroup) onSelect(null, group);
    else onSelect(items[0].id, null);
  };

  const step = (delta: number) => {
    if (!matches.length) return;
    setCurrent((cur + delta + matches.length) % matches.length);
  };

  const toggleExpanded = (key: string) => setExpanded(prev => {
    const next = new Set(prev);
    next.has(key) ? next.delete(key) : next.add(key);
    return next;
  });

  const renderCard = (e: TextReplacement, nested: boolean) => {
    const res = editResults[e.id];
    const selected = e.id === selectedEditId;
    const pageNo = pageOrder.get(e.pageIndex);
    const overflow = res ? res.overflow : 0;
    return (
      <div
        key={e.id}
        className={`fr-edit${nested ? ' nested' : ''}${selected ? ' selected' : ''}`}
        tabIndex={0}
        onClick={ev => { ev.stopPropagation(); onSelect(e.id, null); onGoToPage(e.pageIndex); }}
        onKeyDown={ev => {
          const d = arrowDelta(ev);
          if (!d) return;
          ev.preventDefault();
          ev.stopPropagation();
          onNudge([e.id], d[0], d[1]);
        }}
      >
        <div className="fr-edit-top">
          <span className="fr-page-chip">{pageNo !== undefined ? `p.${pageNo + 1}` : 'deleted'}</span>
          <span className="fr-old" title={e.text}>{e.text}</span>
          <button type="button" className="btn-icon btn-sm" title="Undo this replacement"
            onClick={ev => { ev.stopPropagation(); onRemove([e.id]); if (selected) onSelect(null, null); }}>
            <Undo2 size={13} />
          </button>
        </div>
        <ReplacementInput value={e.replacement} placeholder="(text removed)" onCommit={v => onPatch([e.id], { replacement: v })} />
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
        {res?.fontMode === 'web' && res.standIn && (
          <div className="fr-badge">
            <Info size={11} />
            <span>Drawn in {res.fontLabel}, an open font with the same spacing as {cleanFontName(e.fontName).split(/[-,]/)[0]}</span>
          </div>
        )}
        {overflow > 0.5 && (
          <div className="fr-badge warn">
            <TriangleAlert size={11} />
            <span>{+overflow.toFixed(1)} pt wider than the original</span>
          </div>
        )}
        {selected && (
          <AdjustControls
            align={e.align}
            squeeze={e.squeeze}
            dx={e.dx}
            dy={e.dy}
            moved={e.dx !== 0 || e.dy !== 0}
            hint="Drag the box on the page, or use the arrow keys (Shift for bigger steps)."
            onAlign={a => onPatch([e.id], { align: a })}
            onSqueeze={on => onPatch([e.id], { squeeze: on })}
            onNudge={(dx, dy) => onNudge([e.id], dx, dy)}
            onReset={() => onPatch([e.id], { dx: 0, dy: 0 })}
          />
        )}
      </div>
    );
  };

  const renderGroup = (key: string, items: TextReplacement[]) => {
    const ids = items.map(r => r.id);
    const selected = key === selectedGroupId;
    const open = expanded.has(key);
    const text = common(items, r => r.replacement);
    const font = common(items, r => `${cleanFontName(r.fontName)} · ${+r.size.toFixed(1)} pt`);
    const dx = common(items, r => r.dx);
    const dy = common(items, r => r.dy);
    const substituted = items.filter(r => editResults[r.id]?.fontMode === 'substitute').length;
    const overflows = items.map(r => editResults[r.id]?.overflow ?? 0).filter(v => v > 0.5);
    const pagesTouched = new Set(items.map(r => r.pageIndex)).size;
    return (
      <div
        key={key}
        className={`fr-edit fr-group${selected ? ' selected' : ''}`}
        tabIndex={0}
        onClick={() => { onSelect(null, key); onGoToPage(items[0].pageIndex); }}
        onKeyDown={ev => {
          const d = arrowDelta(ev);
          if (!d) return;
          ev.preventDefault();
          ev.stopPropagation();
          onNudge(ids, d[0], d[1]);
        }}
      >
        <div className="fr-edit-top">
          <button type="button" className="btn-icon btn-sm" title={open ? 'Hide the individual replacements' : 'Show the individual replacements'}
            onClick={ev => { ev.stopPropagation(); toggleExpanded(key); }}>
            {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
          <span className="fr-old" title={items[0].find ?? items[0].text}>{items[0].find ?? items[0].text}</span>
          <span className="fr-page-chip">{items.length}×</span>
          <button type="button" className="btn-icon btn-sm" title="Undo this whole group"
            onClick={ev => { ev.stopPropagation(); onRemove(ids); onSelect(null, null); }}>
            <Undo2 size={13} />
          </button>
        </div>
        <ReplacementInput
          value={text ?? ''}
          placeholder={text === undefined ? '(different texts)' : '(text removed)'}
          onCommit={v => onPatch(ids, { replacement: v })}
        />
        <div className="fr-meta">
          {font !== undefined && <span className="fr-swatch" style={{ background: items[0].cssColor }} />}
          <span>{font ?? 'Mixed fonts'} · {pagesTouched} page{pagesTouched === 1 ? '' : 's'}</span>
        </div>
        {substituted > 0 && (
          <div className="fr-badge warn">
            <TriangleAlert size={11} />
            <span>{substituted} of {items.length} use a substitute font</span>
          </div>
        )}
        {overflows.length > 0 && (
          <div className="fr-badge warn">
            <TriangleAlert size={11} />
            <span>{overflows.length} of {items.length} wider than the original (up to {+Math.max(...overflows).toFixed(1)} pt)</span>
          </div>
        )}
        {selected && (
          <AdjustControls
            align={common(items, r => r.align)}
            squeeze={items.every(r => r.squeeze)}
            dx={dx}
            dy={dy}
            moved={items.some(r => r.dx !== 0 || r.dy !== 0)}
            hint="Moves every replacement in this group together. Drag any of its boxes on the page, or use the arrow keys."
            onAlign={a => onPatch(ids, { align: a })}
            onSqueeze={on => onPatch(ids, { squeeze: on })}
            onNudge={(x, y) => onNudge(ids, x, y)}
            onReset={() => onPatch(ids, { dx: 0, dy: 0 })}
          />
        )}
        {open && (
          <div className="fr-group-items">
            {items.map(e => renderCard(e, true))}
          </div>
        )}
      </div>
    );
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

      {fontReport !== null && fontReport.length > 0 && (
        <div className="fr-fonts">
          <button type="button" className="fr-fonts-toggle" onClick={() => setShowFonts(v => !v)}>
            {showFonts ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span>Document fonts</span>
            <span className="fr-fonts-summary">
              {fontReport.filter(f => f.status !== 'none').length} of {fontReport.length} ready
            </span>
          </button>
          {showFonts && (
            <ul className="fr-fonts-list">
              {fontReport.map(f => (
                <li key={f.name}>
                  <span className={`fr-font-dot ${f.status}`} />
                  <span className="fr-font-name" title={f.name}>{f.name}</span>
                  <span className="fr-font-status">
                    {f.status === 'downloaded' ? 'Downloaded'
                      : f.status === 'standin' ? `${f.label} (same spacing)`
                      : f.status === 'builtin' ? 'Built-in match'
                      : 'Similar font if needed'}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="fr-edits-header">
        <span className="settings-section-title" style={{ margin: 0 }}>
          Replacements{replacements.length ? ` (${replacements.length} · ${groups.length} group${groups.length === 1 ? '' : 's'})` : ''}
        </span>
        <span style={{ flex: 1 }} />
        {replacements.length > 0 && (
          <button type="button" className="btn-ghost btn-sm" style={{ fontSize: 11, padding: '2px 6px', whiteSpace: 'nowrap' }}
            onClick={() => { onClear(); onSelect(null, null); }}>
            Undo all
          </button>
        )}
      </div>

      <div className="fr-edits">
        {replacements.length === 0 && (
          <p className="fr-empty">Each search you replace becomes a group here. Select a group to move all of its replacements together.</p>
        )}
        {groups.map(g => (g.items.length === 1 ? renderCard(g.items[0], false) : renderGroup(g.key, g.items)))}
      </div>
    </aside>
  );
};
