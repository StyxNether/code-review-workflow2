import { useId, useState } from 'react';
import type { RunDetailDto } from '@crw2/workflow/protocol';

type GraphDto = RunDetailDto['graph'];
type GraphNode = GraphDto['nodes'][number];
type GraphEdge = GraphDto['edges'][number];

interface PositionedNode {
  node: GraphNode;
  x: number;
  y: number;
}

const NODE_WIDTH = 176;
const NODE_HEIGHT = 62;
const COLUMN_GAP = 72;
const ROW_GAP = 26;
const MIN_ZOOM = 0.6;
const MAX_ZOOM = 1.8;
const ZOOM_STEP = 0.2;

/**
 * Layered left-to-right layout based on forward edge direction. Back edges
 * found by a DFS from the entry node are ignored for ranking so loop bodies
 * (e.g. review → gate → fix → review) stay in logical order instead of pulling
 * the loop target behind nodes that execute after it.
 */
export function layoutGraph(nodes: GraphNode[], edges: GraphEdge[]): {
  positioned: PositionedNode[];
  width: number;
  height: number;
  byId: Map<string, PositionedNode>;
} {
  const nodeIds = new Set(nodes.map((node) => node.id));
  const validEdges = edges
    .map((edge, index) => ({ edge, index }))
    .filter(({ edge }) => nodeIds.has(edge.from) && nodeIds.has(edge.to));
  const outgoing = new Map<string, Array<{ edge: GraphEdge; index: number }>>();
  for (const node of nodes) outgoing.set(node.id, []);
  for (const item of validEdges) outgoing.get(item.edge.from)!.push(item);

  const state = new Map<string, 0 | 1 | 2>();
  const backEdgeIndices = new Set<number>();
  const visit = (id: string): void => {
    state.set(id, 1);
    for (const { edge, index } of outgoing.get(id) ?? []) {
      const targetState = state.get(edge.to) ?? 0;
      if (targetState === 1) backEdgeIndices.add(index);
      else if (targetState === 0) visit(edge.to);
    }
    state.set(id, 2);
  };
  const entry = nodes.find((node) => node.entry) ?? nodes[0];
  if (entry !== undefined) visit(entry.id);
  for (const node of nodes) {
    if ((state.get(node.id) ?? 0) === 0) visit(node.id);
  }

  const incoming = new Map<string, string[]>();
  for (const node of nodes) incoming.set(node.id, []);
  for (const { edge, index } of validEdges) {
    if (!backEdgeIndices.has(index)) incoming.get(edge.to)!.push(edge.from);
  }
  const levels = new Map<string, number>();
  const visiting = new Set<string>();
  const levelOf = (id: string, depth: number): number => {
    const cached = levels.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id) || depth > 30) return 0;
    visiting.add(id);
    let level = 0;
    for (const from of incoming.get(id) ?? []) {
      level = Math.max(level, levelOf(from, depth + 1) + 1);
    }
    visiting.delete(id);
    levels.set(id, level);
    return level;
  };
  for (const node of nodes) levelOf(node.id, 0);

  const columns = new Map<number, GraphNode[]>();
  for (const node of nodes) {
    const level = levels.get(node.id) ?? 0;
    const column = columns.get(level) ?? [];
    column.push(node);
    columns.set(level, column);
  }
  const positioned: PositionedNode[] = [];
  let maxRows = 1;
  let maxColumn = 0;
  for (const [level, column] of [...columns.entries()].sort((a, b) => a[0] - b[0])) {
    maxColumn = Math.max(maxColumn, level);
    maxRows = Math.max(maxRows, column.length);
  }
  // Center shorter columns vertically so single-node ranks align with the
  // middle of parallel branches instead of sticking to the top row.
  for (const [level, column] of [...columns.entries()].sort((a, b) => a[0] - b[0])) {
    const rowOffset = (maxRows - column.length) / 2;
    column.forEach((node, index) => {
      positioned.push({
        node,
        x: 24 + level * (NODE_WIDTH + COLUMN_GAP),
        y: 24 + (index + rowOffset) * (NODE_HEIGHT + ROW_GAP),
      });
    });
  }
  const width = Math.max(360, 24 + (maxColumn + 1) * (NODE_WIDTH + COLUMN_GAP) + 24);
  const height = Math.max(140, 24 + maxRows * (NODE_HEIGHT + ROW_GAP) + 24);
  return {
    positioned,
    width,
    height,
    byId: new Map(positioned.map((entry) => [entry.node.id, entry])),
  };
}

const STATUS_LABEL: Record<string, string> = {
  idle: '未执行',
  running: '运行中',
  completed: '完成',
  failed: '失败',
  retried: '重试',
  abandoned: '已放弃',
};

export interface GraphViewProps {
  graph: GraphDto;
  selectedNodeId?: string | null;
  onSelectNode?: (nodeId: string) => void;
}

/**
 * Real-time workflow graph rendered as SVG from Spec nodes/edges + live status.
 * Supports node selection (click/Enter/Space) and local zoom without external
 * dependencies.
 */
export function GraphView({
  graph,
  selectedNodeId,
  onSelectNode,
}: GraphViewProps): React.JSX.Element {
  const { positioned, width, height, byId } = layoutGraph(graph.nodes, graph.edges);
  const fitZoom = width > 1200 ? 0.8 : width > 1080 ? 0.9 : 1;
  const [zoom, setZoom] = useState(fitZoom);
  const markerBase = useId().replace(/:/g, '');
  const arrowId = `graph-arrow-${markerBase}`;
  const clampZoom = (value: number): number =>
    Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 10) / 10));

  return (
    <div className="graph-shell" data-testid="run-graph">
      <div className="graph-toolbar">
        <button
          type="button"
          className="btn btn-small"
          data-testid="graph-zoom-out"
          aria-label="缩小工作流图"
          disabled={zoom <= MIN_ZOOM}
          onClick={() => setZoom((prev) => clampZoom(prev - ZOOM_STEP))}
        >
          −
        </button>
        <span className="muted small" data-testid="graph-zoom-label">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          className="btn btn-small"
          data-testid="graph-zoom-in"
          aria-label="放大工作流图"
          disabled={zoom >= MAX_ZOOM}
          onClick={() => setZoom((prev) => clampZoom(prev + ZOOM_STEP))}
        >
          +
        </button>
        <button
          type="button"
          className="btn btn-small"
          data-testid="graph-zoom-reset"
          onClick={() => setZoom(1)}
        >
          重置
        </button>
        {onSelectNode !== undefined && <span className="muted small">点击节点查看其工作日志</span>}
      </div>
      <div className="graph-wrap">
        <div
          className="graph-zoom-inner"
          style={{ width: Math.round(width * zoom), height: Math.round(height * zoom) }}
        >
          <svg
            className="graph-svg"
            viewBox={`0 0 ${width} ${height}`}
            width={width}
            height={height}
            role={onSelectNode !== undefined ? 'group' : 'img'}
            aria-label="工作流图"
            style={{ transform: `scale(${zoom})`, transformOrigin: 'top left' }}
          >
            <defs>
              <marker
                id={arrowId}
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 0 L 10 5 L 0 10 z" className="graph-arrow-head" />
              </marker>
            </defs>
            {(() => {
              const pairCounts = new Map<string, number>();
              for (const edge of graph.edges) {
                if (byId.has(edge.from) && byId.has(edge.to)) {
                  const key = `${edge.from}->${edge.to}`;
                  pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
                }
              }
              const pairSeen = new Map<string, number>();
              return graph.edges.map((edge, index) => {
                const from = byId.get(edge.from);
                const to = byId.get(edge.to);
                if (from === undefined || to === undefined) return null;
                const pairKey = `${edge.from}->${edge.to}`;
                const pairCount = pairCounts.get(pairKey) ?? 1;
                const pairIndex = pairSeen.get(pairKey) ?? 0;
                pairSeen.set(pairKey, pairIndex + 1);
                // Separate parallel edges (e.g. two conditional gate→fix edges)
                // so their curves and labels do not overlap.
                const offset =
                  pairCount > 1 ? (pairIndex - (pairCount - 1) / 2) * 24 : 0;
                const x1 = from.x + NODE_WIDTH;
                const y1 = from.y + NODE_HEIGHT / 2;
                const x2 = to.x;
                const y2 = to.y + NODE_HEIGHT / 2;
                const backward = x2 <= x1;
                const midX = (x1 + x2) / 2;
                const path = backward
                  ? `M ${x1} ${y1} C ${x1 + 50} ${y1 + 60 + offset}, ${x2 - 50} ${y2 + 60 + offset}, ${x2} ${y2}`
                  : `M ${x1} ${y1} C ${midX} ${y1 + offset}, ${midX} ${y2 + offset}, ${x2} ${y2}`;
                const labelX = backward ? midX : (x1 + x2) / 2;
                const labelY = backward
                  ? Math.max(y1, y2) + 46 + offset
                  : (y1 + y2) / 2 - 6 + offset;
                return (
                  <g
                    key={`${edge.from}-${edge.to}-${String(index)}`}
                    className={`graph-edge${backward ? ' graph-edge-back' : ''}`}
                    data-edge={`${edge.from}->${edge.to}`}
                  >
                    <path d={path} className="graph-edge-line" markerEnd={`url(#${arrowId})`} />
                    {(edge.when !== undefined || edge.label !== undefined) && (
                      <text x={labelX} y={labelY} textAnchor="middle" className="graph-edge-label">
                        {edge.label ?? edge.when}
                      </text>
                    )}
                  </g>
                );
              });
            })()}
            {positioned.map(({ node, x, y }) => {
              const selected = selectedNodeId === node.id;
              const interactive = onSelectNode !== undefined;
              return (
                <g
                  key={node.id}
                  data-testid={`graph-node-${node.id}`}
                  data-status={node.status}
                  data-selected={selected ? 'true' : 'false'}
                  className={`graph-node graph-node-${node.status}${node.entry ? ' graph-node-entry' : ''}${selected ? ' graph-node-selected' : ''}`}
                  role={interactive ? 'button' : undefined}
                  tabIndex={interactive ? 0 : undefined}
                  aria-label={`节点 ${node.label}（${node.type}）状态 ${STATUS_LABEL[node.status] ?? node.status}`}
                  onClick={interactive ? () => onSelectNode(node.id) : undefined}
                  onKeyDown={
                    interactive
                      ? (event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            onSelectNode(node.id);
                          }
                        }
                      : undefined
                  }
                >
                  <rect x={x} y={y} width={NODE_WIDTH} height={NODE_HEIGHT} rx={10} className="graph-node-box" />
                  <text x={x + 12} y={y + 22} className="graph-node-title">
                    {node.label}
                  </text>
                  <text x={x + 12} y={y + 40} className="graph-node-meta">
                    {node.type}
                    {node.role !== undefined ? ` · ${node.role}` : ''}
                  </text>
                  <text x={x + 12} y={y + 55} className="graph-node-status">
                    {STATUS_LABEL[node.status] ?? node.status}
                    {node.executions > 0 ? ` · ×${String(node.executions)}` : ''}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      </div>
    </div>
  );
}
