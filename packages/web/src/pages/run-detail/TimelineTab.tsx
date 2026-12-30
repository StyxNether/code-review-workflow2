import type { EventEnvelopeV1 } from '@crw2/workflow/protocol';
import { JsonView } from '../../components/JsonView';
import { detailSummaryText } from './types';

export interface TimelineTabProps {
  events: EventEnvelopeV1[];
}

/** Durable event timeline for one run (replayed + live SSE events). */
export function TimelineTab({ events }: TimelineTabProps): React.JSX.Element {
  return (
    <div className="card" data-testid="timeline">
      <h2>事件时间线（{events.length}）</h2>
      {events.length === 0 ? (
        <p className="muted">暂无事件</p>
      ) : (
        <div className="timeline-list">
          {events.map((event) => (
            <div key={event.seq} className="timeline-event" data-testid="timeline-event" data-type={event.type}>
              <div className="timeline-head">
                <span className="seq">#{event.seq}</span>
                <span className="badge">{event.type}</span>
                <span className="muted small">{event.ts}</span>
                <span className="muted small">{detailSummaryText(event)}</span>
              </div>
              <JsonView value={event.data} label="data" />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
