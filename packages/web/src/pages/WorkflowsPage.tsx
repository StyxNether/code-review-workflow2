import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  SpecPatchProposeResponseDto,
  SpecRevisionDto,
  WorkflowCatalogSummaryDto,
  WorkflowDetailResponseDto,
  WorkflowFileIssueDto,
  WorkflowValidateResponseDto,
} from '@crw2/workflow/protocol';
import { api, errorMessage } from '../api';
import { JsonView } from '../components/JsonView';
import { LoadStateNotice } from '../components/LoadState';
import { MermaidBlock } from '../components/MermaidBlock';
import { RevisionActions } from '../components/RevisionActions';
import { StatusBadge } from '../components/StatusBadge';
import { runGatedTask } from '../gated-task';
import { createLatestRequestGate } from '../latest-request';
import { loadPhase } from '../load-state';
import {
  clearActionError,
  clearLoadError,
  createPageErrorState,
  setActionError,
  setLoadError,
  visibleError,
} from '../page-errors';
import { detailForSelection, loadGatedDetail } from '../selected-detail';
import { validateOptionalDecisionReason, validateRationale } from '../validation';

const SAMPLE_PATCH = JSON.stringify(
  [{ op: 'replace', path: '/description', value: '更新后的工作流描述' }],
  null,
  2,
);

function formatPatch(revision: SpecRevisionDto): string {
  if (revision.patch !== undefined && revision.patch.length > 0) {
    return revision.patch
      .map((operation) => {
        const record = operation as unknown as Record<string, unknown>;
        const value = record.value !== undefined ? ` → ${JSON.stringify(record.value)}` : '';
        const from = record.from !== undefined ? ` from ${String(record.from)}` : '';
        return `${String(record.op)} ${String(record.path)}${from}${value}`;
      })
      .join('\n');
  }
  if (revision.diff !== undefined) return revision.diff;
  return '（无补丁）';
}

/** Workflow templates/Spec/mermaid view, revision history and patch approval. */
export function WorkflowsPage(): React.JSX.Element {
  const [workflows, setWorkflows] = useState<WorkflowCatalogSummaryDto[]>([]);
  const [fileErrors, setFileErrors] = useState<WorkflowFileIssueDto[]>([]);
  const [selectedId, setSelectedId] = useState<string>('review-fix-loop');
  const [detail, setDetail] = useState<WorkflowDetailResponseDto | null>(null);
  const [errors, setErrors] = useState(createPageErrorState);
  const [notice, setNotice] = useState<string | null>(null);
  const [listLoaded, setListLoaded] = useState(false);
  const [listLoading, setListLoading] = useState(true);
  const [detailLoaded, setDetailLoaded] = useState(false);
  const [detailLoading, setDetailLoading] = useState(true);
  const [patchText, setPatchText] = useState(SAMPLE_PATCH);
  const [rationale, setRationale] = useState('调整工作流定义');
  const [rationaleError, setRationaleError] = useState<string | null>(null);
  const [proposing, setProposing] = useState(false);
  const [proposeResult, setProposeResult] = useState<SpecPatchProposeResponseDto | null>(null);
  const [reasonByRevision, setReasonByRevision] = useState<Record<string, string>>({});
  const [decisionErrors, setDecisionErrors] = useState<Record<string, string>>({});
  const [busyRevision, setBusyRevision] = useState<string | null>(null);
  const [validateText, setValidateText] = useState('');
  const [validating, setValidating] = useState(false);
  const [validateResult, setValidateResult] = useState<WorkflowValidateResponseDto | null>(null);
  const listGate = useRef(createLatestRequestGate());
  const detailGate = useRef(createLatestRequestGate());
  const validateGate = useRef(createLatestRequestGate());
  const selectedIdRef = useRef(selectedId);

  const loadList = useCallback(async (): Promise<void> => {
    const seq = listGate.current.next();
    setListLoading(true);
    try {
      const data = await api<{
        workflows: WorkflowCatalogSummaryDto[];
        errors?: WorkflowFileIssueDto[];
      }>('/api/workflows');
      if (!listGate.current.isCurrent(seq)) return;
      setWorkflows(data.workflows);
      setFileErrors(data.errors ?? []);
      setListLoaded(true);
      setListLoading(false);
      setErrors((prev) => clearLoadError(prev, 'list'));
    } catch (caught) {
      if (listGate.current.isCurrent(seq)) {
        setListLoading(false);
        setErrors((prev) => setLoadError(prev, 'list', errorMessage(caught)));
      }
    }
  }, []);

  const loadDetail = useCallback(async (workflowId: string): Promise<void> => {
    setDetailLoading(true);
    await loadGatedDetail({
      gate: detailGate.current,
      load: () =>
        api<WorkflowDetailResponseDto>(`/api/workflows/${encodeURIComponent(workflowId)}`),
      onSuccess: (data) => {
        if (data.workflowId === workflowId) {
          setDetail(data);
          setDetailLoaded(true);
          setDetailLoading(false);
          setErrors((prev) => clearLoadError(prev, 'detail'));
        } else {
          setDetailLoading(false);
        }
      },
      onError: (message) => {
        setDetailLoading(false);
        setErrors((prev) => setLoadError(prev, 'detail', message));
      },
    });
  }, []);

  const activeDetail = detailForSelection(detail, selectedId, (item) => item.workflowId);
  const error = visibleError(errors, ['detail', 'list']);
  const listPhase = loadPhase({
    loading: listLoading,
    loaded: listLoaded,
    error: errors.loadErrors.list ?? null,
  });
  const detailPhase = loadPhase({
    loading: detailLoading,
    loaded: detailLoaded || activeDetail !== null,
    error: errors.loadErrors.detail ?? null,
  });

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    // Selection change invalidates in-flight detail requests and drops the
    // previous workflow's data immediately; nothing old stays actionable.
    selectedIdRef.current = selectedId;
    detailGate.current.invalidate();
    setDetail(null);
    setDetailLoaded(false);
    setDetailLoading(true);
    setErrors((prev) => clearLoadError(prev, 'detail'));
    void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  // Poll so proposals raised by running agents (awaiting explicit approval)
  // appear without a manual refresh.
  useEffect(() => {
    const timer = setInterval(() => {
      void loadList();
      void loadDetail(selectedId);
    }, 3000);
    return () => clearInterval(timer);
  }, [selectedId, loadList, loadDetail]);

  const validateSpec = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setErrors((prev) => clearActionError(prev));
    setNotice(null);
    setValidateResult(null);
    if (validateText.trim().length === 0) {
      setErrors((prev) => setActionError(prev, '请粘贴工作流 Spec 文本（JSON 或 YAML）'));
      return;
    }
    setValidating(true);
    await runGatedTask({
      gate: validateGate.current,
      task: () =>
        api<WorkflowValidateResponseDto>('/api/workflows/validate', {
          method: 'POST',
          body: { content: validateText },
        }),
      onSuccess: (result) => setValidateResult(result),
      onError: (message) => {
        setValidateResult(null);
        setErrors((prev) => setActionError(prev, message));
      },
      onSettled: () => setValidating(false),
    });
  };

  const propose = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setErrors((prev) => clearActionError(prev));
    setNotice(null);
    if (activeDetail === null) {
      setErrors((prev) => setActionError(prev, '工作流详情尚未加载完成，请稍后再试'));
      return;
    }
    const rationaleResult = validateRationale(rationale, '提案理由');
    if (!rationaleResult.ok) {
      setRationaleError(rationaleResult.message);
      return;
    }
    setRationaleError(null);
    const workflowId = activeDetail.workflowId;
    let patch: unknown;
    try {
      patch = JSON.parse(patchText) as unknown;
    } catch {
      setErrors((prev) => setActionError(prev, '补丁必须是合法的 JSON Patch 数组（RFC 6902）'));
      return;
    }
    setProposing(true);
    try {
      const result = await api<SpecPatchProposeResponseDto>(
        `/api/workflows/${encodeURIComponent(workflowId)}/patches`,
        { method: 'POST', body: { patch, rationale: rationaleResult.value } },
      );
      if (selectedIdRef.current !== workflowId) return;
      setProposeResult(result);
      if (result.status === 'rejected') {
        setErrors((prev) =>
          setActionError(prev, `补丁被拒绝：${(result.errors ?? [result.reason ?? 'unknown']).join('；')}`),
        );
      } else {
        setNotice(
          result.status === 'proposed'
            ? `补丁提案已创建并等待审批：${result.revisionId}`
            : `补丁已生效：${result.revisionId}`,
        );
      }
      await loadDetail(workflowId);
      await loadList();
    } catch (caught) {
      setErrors((prev) => setActionError(prev, errorMessage(caught)));
    } finally {
      setProposing(false);
    }
  };

  const decide = async (revisionId: string, action: 'approve' | 'reject'): Promise<void> => {
    setErrors((prev) => clearActionError(prev));
    setNotice(null);
    if (activeDetail === null) {
      setErrors((prev) => setActionError(prev, '工作流详情尚未加载完成，请稍后再试'));
      return;
    }
    const reasonResult = validateOptionalDecisionReason(reasonByRevision[revisionId] ?? '', '决定理由');
    if (!reasonResult.ok) {
      setDecisionErrors((prev) => ({ ...prev, [revisionId]: reasonResult.message }));
      return;
    }
    setDecisionErrors((prev) => {
      if (!(revisionId in prev)) return prev;
      const next = { ...prev };
      delete next[revisionId];
      return next;
    });
    const workflowId = activeDetail.workflowId;
    setBusyRevision(revisionId);
    try {
      const result = await api<SpecPatchProposeResponseDto>(
        `/api/workflows/${encodeURIComponent(workflowId)}/patches/${encodeURIComponent(revisionId)}/${action}`,
        {
          method: 'POST',
          body: reasonResult.value !== undefined ? { reason: reasonResult.value } : {},
        },
      );
      if (selectedIdRef.current !== workflowId) return;
      if (action === 'approve' && result.status === 'rejected') {
        setErrors((prev) =>
          setActionError(
            prev,
            `批准失败（修订已拒绝）：${result.reason ?? (result.errors ?? []).join('；')}`,
          ),
        );
      } else if (action === 'reject' && result.status === 'approved') {
        setNotice(`修订 ${revisionId} 已是 approved 状态（幂等返回，未改变）`);
      } else {
        setNotice(
          action === 'approve'
            ? `已批准修订 ${revisionId}（${result.status}）`
            : `已拒绝修订 ${revisionId}`,
        );
      }
      await loadDetail(workflowId);
      await loadList();
    } catch (caught) {
      setErrors((prev) => setActionError(prev, errorMessage(caught)));
    } finally {
      setBusyRevision(null);
    }
  };

  return (
    <div className="page page-wide" data-testid="workflows-page">
      <h1>工作流与 Spec 补丁</h1>
      {error !== null && (
        <div
          className="notice notice-error notice-row"
          role="alert"
          data-testid="workflows-error"
          data-error-source={errors.actionError !== null ? 'action' : 'load'}
        >
          <span>{error}</span>
          {errors.actionError === null && (
            <button
              type="button"
              className="btn btn-small"
              data-testid="workflows-retry"
              onClick={() => {
                void loadList();
                void loadDetail(selectedId);
              }}
            >
              重试
            </button>
          )}
        </div>
      )}
      {notice !== null && (
        <div className="notice notice-ok" role="status" data-testid="workflows-notice">
          {notice}
        </div>
      )}
      <div className="two-col">
        <div className="col col-narrow">
          <div className="card">
            <h2>模板与工作流</h2>
            <LoadStateNotice
              phase={listPhase}
              loadingText="正在加载工作流…"
              errorText={errors.loadErrors.list ?? null}
              onRetry={() => void loadList()}
              testId="workflow-list"
            />
            {listPhase === 'ready' &&
              (workflows.length === 0 ? (
                <p className="muted">暂无可用工作流</p>
              ) : (
                <ul className="plain-list" data-testid="workflow-list">
                  {workflows.map((workflow) => (
                    <li key={workflow.id}>
                      <button
                        type="button"
                        className={`list-item ${workflow.id === selectedId ? 'list-item-active' : ''}`}
                        data-testid="workflow-item"
                        data-workflow-id={workflow.id}
                        onClick={() => {
                          setSelectedId(workflow.id);
                          setProposeResult(null);
                          setErrors((prev) => clearActionError(prev));
                          setNotice(null);
                        }}
                      >
                        <span>
                          {workflow.name}
                          <span className="muted small"> · {workflow.id}</span>
                        </span>
                        <span className="muted small">
                          {workflow.source} · 修订 {workflow.revisionCount}
                          {workflow.pendingPatches > 0 ? ` · 待审批 ${workflow.pendingPatches}` : ''}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ))}
          </div>
          {fileErrors.length > 0 && (
            <div className="card" data-testid="workflow-file-errors">
              <h2>自定义工作流文件错误（{fileErrors.length}）</h2>
              <p className="muted small">
                以下文件位于数据目录 workflows/，未注册为可用工作流；修正后刷新即可生效：
              </p>
              {fileErrors.map((item) => (
                <div key={item.file} className="notice notice-error">
                  <div>
                    <code>{item.file}</code>
                  </div>
                  {item.errors.map((message, index) => (
                    <div key={index}>{message}</div>
                  ))}
                </div>
              ))}
            </div>
          )}
          <form className="card form-grid" onSubmit={(event) => void validateSpec(event)}>
            <h2>校验 Spec（JSON / YAML）</h2>
            <p className="muted small">
              粘贴自定义工作流 Spec 正文，校验并编译返回 specHash 与 mermaid；不会注册或运行工作流。
            </p>
            <label className="field">
              <span>Spec 文本</span>
              <textarea
                data-testid="workflow-validate-textarea"
                rows={6}
                value={validateText}
                onChange={(event) => {
                  validateGate.current.invalidate();
                  setValidateText(event.target.value);
                  setValidateResult(null);
                  setValidating(false);
                }}
                placeholder="specVersion: 1\nid: my-workflow\n..."
              />
            </label>
            <div className="form-actions">
              <button
                type="submit"
                className="btn btn-primary"
                data-testid="workflow-validate-btn"
                disabled={validating}
              >
                {validating ? '校验中…' : '校验 Spec'}
              </button>
            </div>
            {validateResult !== null && (
              <div
                className={`notice ${validateResult.valid ? 'notice-ok' : 'notice-error'}`}
                data-testid="workflow-validate-result"
              >
                {validateResult.valid ? (
                  <>
                    <div>
                      校验通过：<code>{validateResult.specId}</code> · specHash{' '}
                      <code>{validateResult.specHash}</code>
                    </div>
                    {validateResult.mermaid !== undefined && (
                      <MermaidBlock mermaid={validateResult.mermaid} />
                    )}
                  </>
                ) : (
                  validateResult.errors.map((message, index) => <div key={index}>{message}</div>)
                )}
              </div>
            )}
          </form>
        </div>

        <div className="col col-grow">
          {activeDetail !== null ? (
            <div data-testid="workflow-detail" data-workflow-id={activeDetail.workflowId}>
              <div className="card">
                <div className="list-toolbar">
                  <div>
                    <h2>
                      {activeDetail.name} <span className="muted small">{activeDetail.workflowId}</span>
                    </h2>
                    <div className="muted small">
                      来源 {activeDetail.source} · specHash <code>{activeDetail.specHash}</code>
                    </div>
                  </div>
                  <div>
                    <span className={`badge ${activeDetail.validation.valid ? 'badge-ok' : 'badge-error'}`}>
                      {activeDetail.validation.valid ? '校验通过' : '校验失败'}
                    </span>
                  </div>
                </div>
                {!activeDetail.validation.valid && (
                  <div className="notice notice-error">
                    {activeDetail.validation.errors.map((item, index) => (
                      <div key={index}>{item}</div>
                    ))}
                  </div>
                )}
                <details open>
                  <summary>Mermaid 图</summary>
                  <MermaidBlock mermaid={activeDetail.mermaid} testId="workflow-mermaid" />
                </details>
                <JsonView value={activeDetail.spec} label="Spec JSON" testId="workflow-spec" />
              </div>

              <form className="card form-grid" onSubmit={(event) => void propose(event)}>
                <h2>提出 Spec 补丁（JSON Patch RFC 6902）</h2>
                <p className="muted small">
                  补丁只会先成为 proposed 修订；批准后才生成不可变新修订并生效于后续运行。当前基础修订：
                  <code>{activeDetail.latestApprovedRevisionId ?? '无'}</code>
                </p>
                <label className="field">
                  <span>JSON Patch 数组</span>
                  <textarea
                    data-testid="patch-textarea"
                    rows={5}
                    value={patchText}
                    onChange={(event) => setPatchText(event.target.value)}
                  />
                </label>
                <label className="field">
                  <span>提案理由</span>
                  <input
                    data-testid="patch-rationale"
                    aria-label="提案理由"
                    aria-invalid={rationaleError !== null}
                    value={rationale}
                    onChange={(event) => {
                      setRationale(event.target.value);
                      setRationaleError(null);
                    }}
                  />
                  {rationaleError !== null && (
                    <span className="field-error" role="alert" data-testid="patch-rationale-error">
                      {rationaleError}
                    </span>
                  )}
                </label>
                <div className="form-actions">
                  <button
                    type="submit"
                    className="btn btn-primary"
                    data-testid="patch-submit"
                    disabled={proposing || activeDetail === null}
                  >
                    {proposing ? '提交中…' : '提交补丁提案'}
                  </button>
                </div>
                {proposeResult !== null && (
                  <div className="notice" data-testid="propose-result">
                    结果：{proposeResult.status}（{proposeResult.revisionId}）
                    {proposeResult.diffText !== undefined && (
                      <pre className="code-block">{proposeResult.diffText}</pre>
                    )}
                  </div>
                )}
              </form>

              <div className="card">
                <h2>修订历史（{activeDetail.revisions.length}）</h2>
                <div data-testid="revision-list">
                  {activeDetail.revisions.map((revision) => (
                    <div
                      key={revision.id}
                      className="revision-row"
                      data-testid="revision-row"
                      data-revision-id={revision.id}
                      data-status={revision.status}
                    >
                      <div className="revision-head">
                        <code>{revision.id}</code>
                        <StatusBadge status={revision.status} testId="revision-status" />
                        <span className="muted small">
                          actor {revision.actor} · {revision.createdAt}
                          {revision.decidedBy !== undefined ? ` · 决定者 ${revision.decidedBy}` : ''}
                        </span>
                      </div>
                      <div>理由：{revision.rationale}</div>
                      {revision.parentRevisionId !== undefined && (
                        <div className="muted small">父修订：{revision.parentRevisionId}</div>
                      )}
                      {revision.reason !== undefined && (
                        <div className="muted small">决定理由：{revision.reason}</div>
                      )}
                      <pre className="code-block diff-text">{formatPatch(revision)}</pre>
                      {revision.diff !== undefined && (
                        <details>
                          <summary>规范化 Diff（JSON）</summary>
                          <pre className="code-block diff-text">{revision.diff}</pre>
                        </details>
                      )}
                      {revision.status === 'proposed' && (
                        <RevisionActions
                          reason={reasonByRevision[revision.id] ?? ''}
                          reasonError={decisionErrors[revision.id] ?? null}
                          busy={busyRevision !== null}
                          disabled={activeDetail === null}
                          onReasonChange={(value) => {
                            setReasonByRevision((prev) => ({
                              ...prev,
                              [revision.id]: value,
                            }));
                            setDecisionErrors((prev) => {
                              if (!(revision.id in prev)) return prev;
                              const next = { ...prev };
                              delete next[revision.id];
                              return next;
                            });
                          }}
                          onApprove={() => void decide(revision.id, 'approve')}
                          onReject={() => void decide(revision.id, 'reject')}
                        />
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="card" data-testid="workflow-detail-placeholder">
              <LoadStateNotice
                phase={detailPhase}
                loadingText="正在加载工作流详情…"
                errorText={errors.loadErrors.detail ?? null}
                onRetry={() => void loadDetail(selectedId)}
                testId="workflow-detail"
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
