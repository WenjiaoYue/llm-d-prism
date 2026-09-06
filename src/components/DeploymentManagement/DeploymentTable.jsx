import { useState } from 'react';
import { Check, Copy, FileText, Info, Loader2, Pencil, Trash2 } from 'lucide-react';
import {
    deletionBlockedReason,
    deploymentInternalEndpoint,
    deploymentKind,
    deploymentLocalEndpoint,
    deploymentTitle,
    shortId,
    statusDotClass,
    statusGroup,
    statusLabel,
    statusTone,
} from './deploymentPresentation';
import { DeploymentMonitoringButton } from './DeploymentMonitoringButton';

function StatusDot({ status }) {
    return (
        <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full motion-safe:animate-pulse [animation-duration:2.4s] ${statusDotClass(status)}`}
            title={statusLabel(status)}
            aria-label={statusLabel(status)}
        />
    );
}

function CopyButton({ value, copied, onCopy }) {
    if (!value) return null;
    return (
        <button
            type="button"
            onClick={() => onCopy(value)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[10px] font-medium text-slate-300 transition-colors hover:border-emerald-500/40 hover:text-slate-100"
            title="Copy endpoint"
        >
            {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
        </button>
    );
}

function EndpointCell({ value, copiedEndpoint, onCopy, emptyLabel = '—' }) {
    if (!value) return <span className="text-slate-600">{emptyLabel}</span>;
    return (
        <div className="flex items-center gap-2">
            <span className="min-w-0 truncate font-mono text-[11px] text-slate-400" title={value}>{value}</span>
            <CopyButton value={value} copied={copiedEndpoint === value} onCopy={onCopy} />
        </div>
    );
}

function LocalEndpointCell({ item, connecting, copiedEndpoint, onCopy, onConnectLocalEndpoint }) {
    const localEndpoint = deploymentLocalEndpoint(item);
    if (localEndpoint) {
        return <EndpointCell value={localEndpoint} copiedEndpoint={copiedEndpoint} onCopy={onCopy} />;
    }
    if (item.pending || item.status !== 'ready' || !item.endpoint) {
        return <span className="text-slate-600">—</span>;
    }
    return (
        <button
            type="button"
            onClick={() => onConnectLocalEndpoint?.(item)}
            disabled={connecting}
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[10px] font-medium text-slate-300 transition-colors hover:border-cyan-500/40 hover:text-cyan-200 disabled:opacity-40"
            title="Create local port-forward"
        >
            {connecting && <Loader2 size={11} className="animate-spin" aria-hidden="true" />}
            Connect
        </button>
    );
}

function RowActions({ item, busy, onInspect, onViewPodsLogs, onEdit, onDelete, onNavigate }) {
    const blocked = deletionBlockedReason(item);
    const name = deploymentTitle(item);
    const isInProgress = statusGroup(item.status) === 'In progress';
    return (
        <div className="flex items-center justify-end gap-1">
            <>
                {busy && <Loader2 size={14} className="mr-1 animate-spin text-cyan-300" aria-hidden="true" />}
                <button
                    type="button"
                    onClick={() => onInspect(item)}
                    disabled={busy}
                    aria-label={`View details of ${name}`}
                    title="View details"
                    className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-800/70 hover:text-slate-100 disabled:opacity-40"
                >
                    <Info size={14} />
                </button>
                {!item.pending && <button
                    type="button"
                    onClick={() => onEdit(item)}
                    disabled={busy}
                    aria-label={`Edit description of ${name}`}
                    title="Edit name and description"
                    className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-800/70 hover:text-slate-100 disabled:opacity-40"
                >
                    <Pencil size={14} />
                </button>}
                <button
                    type="button"
                    onClick={() => onViewPodsLogs?.(item)}
                    disabled={busy}
                    aria-label={`View pods and logs of ${name}`}
                    title="View Pods & Logs"
                    className={`rounded-lg p-1.5 transition disabled:opacity-40 ${
                        isInProgress
                            ? 'text-sky-400 bg-sky-500/10 border border-sky-500/30 animate-pulse hover:bg-sky-500/20'
                            : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-100'
                    }`}
                >
                    <FileText size={14} />
                </button>
                {!item.pending && <DeploymentMonitoringButton deployment={item} onNavigate={onNavigate} />}
                {!item.pending && <button
                    type="button"
                    onClick={() => onDelete(item)}
                    disabled={busy || Boolean(blocked)}
                    aria-label={`Delete ${name}`}
                    title={blocked || 'Delete deployment'}
                    className="rounded-lg p-1.5 text-slate-400 transition hover:bg-rose-500/10 hover:text-rose-300 disabled:opacity-40"
                >
                    <Trash2 size={14} />
                </button>}
            </>
        </div>
    );
}

export function DeploymentTable({ items, mutatingId, connectingEndpointId = '', clusterNameById = {}, onInspect, onViewPodsLogs, onEdit, onDelete, onNavigate, onConnectLocalEndpoint }) {
    const [copiedEndpoint, setCopiedEndpoint] = useState('');

    const copyEndpoint = async (value) => {
        if (!value) return;
        try {
            await navigator.clipboard.writeText(value);
            setCopiedEndpoint(value);
            setTimeout(() => setCopiedEndpoint(''), 1500);
        } catch {
            // Clipboard access can be denied by the browser; silently ignore.
        }
    };

    return (
        <>
            {/* Desktop table */}
            <div className="hidden overflow-x-auto rounded-xl border border-slate-800/60 lg:block">
                <table className="w-full min-w-[68rem] border-collapse text-left text-xs">
                    <thead className="bg-slate-950/60 text-slate-400">
                        <tr>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Deployment</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Model</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Type</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Location</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Internal endpoint</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Local endpoint</th>
                            <th scope="col" className="px-4 py-3 text-right text-[10px] font-semibold uppercase tracking-wider">Actions</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                        {items.map((item) => {
                            const internalEndpoint = deploymentInternalEndpoint(item);
                            const busy = mutatingId === item.execution_id;
                            const connecting = connectingEndpointId === item.execution_id;
                            return (
                                <tr
                                    key={item.execution_id}
                                    aria-busy={busy}
                                    className="align-top transition-colors hover:bg-slate-800/40"
                                >
                                    <td className="max-w-[260px] px-4 py-3">
                                        <div className="flex flex-wrap items-center gap-1.5">
                                            <StatusDot status={item.status} />
                                            <span className="truncate font-semibold text-slate-100" title={deploymentTitle(item)}>
                                                {deploymentTitle(item)}
                                            </span>
                                        </div>
                                        <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-500" title={item.description || ''}>
                                            {item.description || 'No description'}
                                        </div>
                                    </td>
                                    <td className="max-w-[180px] truncate px-4 py-3 text-slate-300" title={item.model || ''}>{item.model || '—'}</td>
                                    <td className="px-4 py-3 text-slate-400">{deploymentKind(item)}</td>
                                    <td className="max-w-[200px] px-4 py-3">
                                        <div className="truncate text-slate-300" title={item.cluster_id || ''}>{clusterNameById[item.cluster_id] || item.cluster_id || '—'}</div>
                                        {item.namespace ? (
                                            <div className="flex items-center gap-1.5 mt-0.5">
                                                <span className="truncate text-[11px] font-mono text-slate-500" title={item.namespace}>{item.namespace}</span>
                                                <CopyButton value={item.namespace} copied={copiedEndpoint === item.namespace} onCopy={copyEndpoint} />
                                            </div>
                                        ) : (
                                            <div className="text-[11px] text-slate-500">—</div>
                                        )}
                                    </td>
                                    <td className="max-w-[220px] px-4 py-3">
                                        <EndpointCell value={internalEndpoint} copiedEndpoint={copiedEndpoint} onCopy={copyEndpoint} />
                                    </td>
                                    <td className="max-w-[220px] px-4 py-3">
                                        <LocalEndpointCell
                                            item={item}
                                            connecting={connecting}
                                            copiedEndpoint={copiedEndpoint}
                                            onCopy={copyEndpoint}
                                            onConnectLocalEndpoint={onConnectLocalEndpoint}
                                        />
                                    </td>
                                    <td className="px-4 py-3">
                                        <RowActions item={item} busy={busy} onInspect={onInspect} onViewPodsLogs={onViewPodsLogs} onEdit={onEdit} onDelete={onDelete} onNavigate={onNavigate} />
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>

            {/* Narrow-screen cards */}
            <div className="flex flex-col gap-3 p-3 lg:hidden">
                {items.map((item) => {
                    const busy = mutatingId === item.execution_id;
                    const internalEndpoint = deploymentInternalEndpoint(item);
                    const localEndpoint = deploymentLocalEndpoint(item);
                    const connecting = connectingEndpointId === item.execution_id;
                    return (
                        <div
                            key={item.execution_id}
                            aria-busy={busy}
                            className="rounded-xl border border-slate-800/60 bg-slate-950/40 p-3"
                        >
                            <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <StatusDot status={item.status} />
                                        <span className="truncate text-sm font-semibold text-slate-100">{deploymentTitle(item)}</span>
                                    </div>
                                    <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-500">{item.description || 'No description'}</div>
                                </div>
                            </div>
                            <dl className="mt-3 grid grid-cols-2 gap-2 text-[11px]">
                                <div><dt className="text-slate-600">Model</dt><dd className="truncate text-slate-300">{item.model || '—'}</dd></div>
                                <div><dt className="text-slate-600">Type</dt><dd className="truncate text-slate-300">{deploymentKind(item)}</dd></div>
                                <div><dt className="text-slate-600">Cluster</dt><dd className="truncate text-slate-300">{clusterNameById[item.cluster_id] || item.cluster_id || '—'}</dd></div>
                                <div>
                                    <dt className="text-slate-600">Namespace</dt>
                                    <dd className="flex items-center gap-1.5 truncate text-slate-300">
                                        <span className="truncate font-mono">{item.namespace || '—'}</span>
                                        {item.namespace && <CopyButton value={item.namespace} copied={copiedEndpoint === item.namespace} onCopy={copyEndpoint} />}
                                    </dd>
                                </div>
                            </dl>
                            {(internalEndpoint || localEndpoint || (!item.pending && item.status === 'ready')) && (
                                <div className="mt-3 grid gap-2 text-[11px]">
                                    <div>
                                        <div className="mb-1 text-slate-600">Internal endpoint</div>
                                        <EndpointCell value={internalEndpoint} copiedEndpoint={copiedEndpoint} onCopy={copyEndpoint} />
                                    </div>
                                    <div>
                                        <div className="mb-1 text-slate-600">Local endpoint</div>
                                        <LocalEndpointCell
                                            item={item}
                                            connecting={connecting}
                                            copiedEndpoint={copiedEndpoint}
                                            onCopy={copyEndpoint}
                                            onConnectLocalEndpoint={onConnectLocalEndpoint}
                                        />
                                    </div>
                                </div>
                            )}
                            <div className="mt-3 border-t border-slate-800/60 pt-2">
                                <RowActions item={item} busy={busy} onInspect={onInspect} onViewPodsLogs={onViewPodsLogs} onEdit={onEdit} onDelete={onDelete} onNavigate={onNavigate} />
                            </div>
                        </div>
                    );
                })}
            </div>
        </>
    );
}

export default DeploymentTable;
