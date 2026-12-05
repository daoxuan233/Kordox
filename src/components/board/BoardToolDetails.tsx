import type { BoardEvent } from '../../ipc/types';
import { useChatStore } from '../../state/chat';
import { Unrecorded } from '../common/Unrecorded';
import { clipDetail, toolEventDetail } from './timelineModel';

export function BoardToolDetails({
  event,
  compact = false,
}: {
  event: BoardEvent;
  compact?: boolean;
}) {
  const live = useChatStore((state) =>
    event.spanId === null || event.sourceSeq === null
      ? undefined
      : state.live[event.spanId]?.toolEvents.find(
          (tool) =>
            tool.sourceSeq === event.sourceSeq &&
            tool.shape === event.shape &&
            tool.name === event.title,
        )?.detail,
  );
  const detail = toolEventDetail(event, live);
  const hasCommand =
    /^(command_execution|run_command|Bash)$/.test(event.title) ||
    detail.command !== null ||
    detail.exitCode !== null ||
    detail.output !== null;
  const hasChanges = event.shape === 'file' || detail.changes !== null;
  const hasMcp = event.shape === 'mcp' || detail.server !== null || detail.tool !== null;
  const changes = detail.changes?.slice(0, compact ? 2 : 32);
  const short = (value: string | null, limit: number) =>
    value === null || !compact ? value : clipDetail(value, limit);
  if (!hasCommand && !hasChanges && !hasMcp && detail.note === null && compact) return null;

  return (
    <div className={compact ? 'hc-detail' : 'wb-ed-detail'} data-tool-detail="true">
      {detail.note !== null && <div>{short(detail.note, 160)}</div>}
      {hasCommand && (
        <dl className="wb-tool-detail">
          <dt>command</dt>
          <dd>
            <code>
              <Unrecorded value={short(detail.command, 160)} />
            </code>
          </dd>
          <dt>exitCode</dt>
          <dd>
            <code>
              <Unrecorded value={detail.exitCode} />
            </code>
          </dd>
          <dt>output</dt>
          <dd>
            <pre>
              <Unrecorded value={short(detail.output, 160)} />
            </pre>
          </dd>
        </dl>
      )}
      {hasChanges && (
        <dl className="wb-tool-detail">
          <dt>changes</dt>
          <dd>
            {changes === undefined ? (
              <Unrecorded value={null} />
            ) : changes.length === 0 ? (
              '无变更'
            ) : (
              <ul>
                {changes.map((change, index) => (
                  <li key={index}>
                    <code>
                      <Unrecorded value={short(change.path, 80)} />
                    </code>{' '}
                    · <Unrecorded value={change.kind} />
                  </li>
                ))}
              </ul>
            )}
            {(detail.changesTruncated ||
              (changes?.length ?? 0) < (detail.changes?.length ?? 0)) && (
              <div>另有未展示的变更</div>
            )}
          </dd>
        </dl>
      )}
      {hasMcp && (
        <dl className="wb-tool-detail">
          <dt>server</dt>
          <dd>
            <code>
              <Unrecorded value={short(detail.server, 60)} />
            </code>
          </dd>
          <dt>tool</dt>
          <dd>
            <code>
              <Unrecorded value={short(detail.tool, 60)} />
            </code>
          </dd>
        </dl>
      )}
      {!hasCommand && !hasChanges && !hasMcp && detail.note === null && (
        <>
          detail <Unrecorded value={null} />
        </>
      )}
    </div>
  );
}
