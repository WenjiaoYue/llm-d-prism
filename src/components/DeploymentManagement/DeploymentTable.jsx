import { useState } from 'react';
import { Check, Copy, Info, Loader2, Pencil, Trash2 } from 'lucide-react';
import {
    deletionBlockedReason,
    deploymentEndpoint,
    deploymentKind,
    deploymentTitle,
    shortId,
    statusDotClass,
    statusLabel,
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

function RowActions({ item, busy, onInspect, onEdit, onDelete, onNavigate }) {
    const blocked = deletionBlockedReason(item);
    const name = deploymentTitle(item);
    return (
        <div className="flex items-center justify-end gap-1">
            <>
                {busy && <Loader2 size={14} className="mr-1 animate-spin text-cyan-300" aria-hidden="true" />}
                {!item.pending && <DeploymentMonitoringButton deployment={item} onNavigate={onNavigate} />}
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
                    className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-800/70 hover:text-cyan-300 disabled:opacity-40"
                >
                    <Pencil size={14} />
                </button>}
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

export function DeploymentTable({ items, mutatingId, clusterNameById = {}, onInspect, onEdit, onDelete, onNavigate }) {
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
                <table className="w-full min-w-[56rem] border-collapse text-left text-xs">
                    <thead className="bg-slate-950/60 text-slate-400">
                        <tr>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Deployment</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Model</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Type</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Location</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Endpoint</th>
                            <th scope="col" className="px-4 py-3 text-right text-[10px] font-semibold uppercase tracking-wider">Actions</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                        {items.map((item) => {
                            const endpoint = deploymentEndpoint(item);
                            const busy = mutatingId === item.execution_id;
                            return (
                                <tr
                                    key={item.execution_id}
                                    aria-busy={busy}
                                    className="align-top transition-colors hover:bg-slate-800/40"
                                >
                                    <td className="max-w-[260px] px-4 py-3">
                                        <div className="flex items-center gap-2">
                                            <StatusDot status={item.status} />
                                            <span className="truncate font-semibold text-slate-100" title={deploymentTitle(item)}>
                                                {deploymentTitle(item)}
                                            </span>
                                        </div>
                                        <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-500" title={item.description || ''}>
                                            {item.description || 'No description'}
                                        </div>
                                        <div className="mt-1 font-mono text-[10px] text-slate-600">#{shortId(item.execution_id)}</div>
                                    </td>
                                    <td className="max-w-[180px] truncate px-4 py-3 text-slate-300" title={item.model || ''}>{item.model || '—'}</td>
                                    <td className="px-4 py-3 text-slate-400">{deploymentKind(item)}</td>
                                    <td className="max-w-[200px] px-4 py-3">
                                        <div className="truncate text-slate-300" title={item.cluster_id || ''}>{clusterNameById[item.cluster_id] || item.cluster_id || '—'}</div>
                                        <div className="truncate text-[11px] text-slate-500" title={item.namespace || ''}>{item.namespace || '—'}</div>
                                    </td>
                                    <td className="max-w-[220px] px-4 py-3">
                                        {endpoint ? (
                                            <div className="flex items-center gap-2">
                                                <span className="min-w-0 truncate font-mono text-[11px] text-slate-400" title={endpoint}>{endpoint}</span>
                                                <CopyButton value={endpoint} copied={copiedEndpoint === endpoint} onCopy={copyEndpoint} />
                                            </div>
                                        ) : (
                                            <span className="text-slate-600">—</span>
                                        )}
                                    </td>
                                    <td className="px-4 py-3">
                                        <RowActions item={item} busy={busy} onInspect={onInspect} onEdit={onEdit} onDelete={onDelete} onNavigate={onNavigate} />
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
                    const endpoint = deploymentEndpoint(item);
                    return (
                        <div
                            key={item.execution_id}
                            aria-busy={busy}
                            className="rounded-xl border border-slate-800/60 bg-slate-950/40 p-3"
                        >
                            <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                    <div className="flex items-center gap-2">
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
                            </dl>
                            {endpoint && (
                                <div className="mt-2 flex items-center gap-2">
                                    <span className="min-w-0 truncate font-mono text-[11px] text-slate-400" title={endpoint}>{endpoint}</span>
                                    <CopyButton value={endpoint} copied={copiedEndpoint === endpoint} onCopy={copyEndpoint} />
                                </div>
                            )}
                            <div className="mt-3 border-t border-slate-800/60 pt-2">
                                <RowActions item={item} busy={busy} onInspect={onInspect} onEdit={onEdit} onDelete={onDelete} onNavigate={onNavigate} />
                            </div>
                        </div>
                    );
                })}
            </div>
        </>
    );
}

export default DeploymentTable;
