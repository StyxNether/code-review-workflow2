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

/** Layered left-to-right layout based on edge direction (ignores cycles safely). */
function layoutGraph(nodes: GraphNode[], edges: GraphEdge[]): {
  positioned: PositionedNode[];
  width: number;
  height: number;
  byId: Map<string, PositionedNode>;
} {
  const nodeIds = new Set(nodes.map((node) => node.id));
  const incoming = new Map<string, string[]>();
  for (const node of nodes) incoming.set(node.id, []);
  for (const edge of edges) {
    if (nodeIds.has(edge.from) && nodeIds.has(edge.to)) {
      incoming.get(edge.to)!.push(edge.from);
    }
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
    column.forEach((node, index) => {
      positioned.push({
        node,
        x: 24 + level * (NODE_WIDTH + COLUMN_GAP),
        y: 24 + index * (NODE_HEIGHT + ROW_GAP),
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
  const [zoom, setZoom] = useState(1);
  const markerBase = useId().replace(/:/g, '');
  const { positioned, width, height, byId } = layoutGraph(graph.nodes, graph.edges);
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
            {graph.edges.map((edge, index) => {
              const from = byId.get(edge.from);
              const to = byId.get(edge.to);
              if (from === undefined || to === undefined) return null;
              const x1 = from.x + NODE_WIDTH;
              const y1 = from.y + NODE_HEIGHT / 2;
              const x2 = to.x;
              const y2 = to.y + NODE_HEIGHT / 2;
              const backward = x2 <= x1;
              const midX = (x1 + x2) / 2;
              const path = backward
                ? `M ${x1} ${y1} C ${x1 + 50} ${y1 + 60}, ${x2 - 50} ${y2 + 60}, ${x2} ${y2}`
                : `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`;
              const labelX = backward ? midX : (x1 + x2) / 2;
              const labelY = backward ? Math.max(y1, y2) + 46 : (y1 + y2) / 2 - 6;
              return (
                <g
                  key={`${edge.from}-${edge.to}-${String(index)}`}
                  className={`graph-edge${backward ? ' graph-edge-back' : ''}`}
                >
                  <path d={path} className="graph-edge-line" markerEnd={`url(#${arrowId})`} />
                  {(edge.when !== undefined || edge.label !== undefined) && (
                    <text x={labelX} y={labelY} textAnchor="middle" className="graph-edge-label">
                      {edge.label ?? edge.when}
                    </text>
                  )}
                </g>
              );
            })}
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
