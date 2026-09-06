import { AlertTriangle, FileText, Loader2, RotateCw, Trash2 } from 'lucide-react';
import { nodeProgressSummary, shortId, sourceDisplayName, sourceKindLabel, statusDotClass, statusLabel } from './modelCachePresentation';

function StatusDot({ status }) {
    return (
        <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full motion-safe:animate-pulse [animation-duration:2.4s] ${statusDotClass(status)}`}
            title={statusLabel(status)}
            aria-label={statusLabel(status)}
        />
    );
}

function RowActions({ item, busy, onRetry, onViewLogs, onDelete }) {
    const canRetry = item.status === 'failed';
    const canDelete = item.status !== 'deleting';
    return (
        <div className="flex items-center justify-end gap-1">
            {busy && <Loader2 size={14} className="mr-1 animate-spin text-cyan-300" aria-hidden="true" />}
            <button
                type="button"
                onClick={() => onViewLogs(item)}
                disabled={busy}
                aria-label={`View logs for ${sourceDisplayName(item)}`}
                title="View logs"
                className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-700/50 hover:text-slate-200 disabled:opacity-40"
            >
                <FileText size={14} />
            </button>
            {canRetry && (
                <button
                    type="button"
                    onClick={() => onRetry(item)}
                    disabled={busy}
                    aria-label={`Retry ${sourceDisplayName(item)}`}
                    title="Retry download"
                    className="rounded-lg p-1.5 text-slate-400 transition hover:bg-cyan-500/10 hover:text-cyan-300 disabled:opacity-40"
                >
                    <RotateCw size={14} />
                </button>
            )}
            <button
                type="button"
                onClick={() => onDelete(item)}
                disabled={busy || !canDelete}
                aria-label={`Delete ${sourceDisplayName(item)}`}
                title={canDelete ? 'Delete cached model' : 'Already deleting'}
                className="rounded-lg p-1.5 text-slate-400 transition hover:bg-rose-500/10 hover:text-rose-300 disabled:opacity-40"
            >
                <Trash2 size={14} />
            </button>
        </div>
    );
}

export function ModelCacheTable({ items, mutatingId, clusterNameById = {}, volumeNameById = {}, onRetry, onViewLogs, onDelete }) {
    return (
        <>
            {/* Desktop table */}
            <div className="hidden overflow-x-auto rounded-xl border border-slate-800/60 lg:block">
                <table className="w-full min-w-[56rem] border-collapse text-left text-xs">
                    <thead className="bg-slate-950/60 text-slate-400">
                        <tr>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Model</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Source</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Cluster</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Storage volume</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Progress</th>
                            <th scope="col" className="px-4 py-3 text-right text-[10px] font-semibold uppercase tracking-wider">Actions</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                        {items.map((item) => {
                            const busy = mutatingId === item.id;
                            return (
                                <tr key={item.id} aria-busy={busy} className="align-top transition-colors hover:bg-slate-800/40">
                                    <td className="max-w-[240px] px-4 py-3">
                                        <div className="flex items-center gap-2">
                                            <StatusDot status={item.status} />
                                            <span className="truncate font-semibold text-slate-100" title={sourceDisplayName(item)}>
                                                {sourceDisplayName(item)}
                                            </span>
                                        </div>
                                        <div className="mt-1 font-mono text-[10px] text-slate-600">#{shortId(item.id)}</div>
                                        {item.status === 'failed' && item.failureDetail && (
                                            <div className="mt-0.5 flex items-start gap-1 text-[11px] text-rose-300" title={item.failureDetail}>
                                                <AlertTriangle size={11} className="mt-0.5 shrink-0" aria-hidden="true" />
                                                <span className="line-clamp-2">{item.failureDetail}</span>
                                            </div>
                                        )}
                                    </td>
                                    <td className="px-4 py-3 text-slate-400">{sourceKindLabel(item.source?.kind)}</td>
                                    <td className="max-w-[160px] truncate px-4 py-3 text-slate-300" title={item.clusterId || ''}>
                                        {clusterNameById[item.clusterId] || item.clusterId || '—'}
                                    </td>
                                    <td className="max-w-[200px] truncate px-4 py-3 text-slate-300" title={item.storageVolumeId || ''}>
                                        {volumeNameById[item.storageVolumeId] || item.storageVolumeId || '—'}
                                    </td>
                                    <td className="px-4 py-3 text-slate-300">
                                        {item.status === 'ready' ? 'Complete' : nodeProgressSummary(item)}
                                    </td>
                                    <td className="px-4 py-3">
                                        <RowActions item={item} busy={busy} onRetry={onRetry} onViewLogs={onViewLogs} onDelete={onDelete} />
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
                    const busy = mutatingId === item.id;
                    return (
                        <div key={item.id} aria-busy={busy} className="rounded-xl border border-slate-800/60 bg-slate-950/40 p-3">
                            <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                    <div className="flex items-center gap-2">
                                        <StatusDot status={item.status} />
                                        <span className="truncate text-sm font-semibold text-slate-100">{sourceDisplayName(item)}</span>
                                    </div>
                                    <div className="mt-0.5 text-[11px] text-slate-500">{sourceKindLabel(item.source?.kind)}</div>
                                </div>
                            </div>
                            <dl className="mt-3 grid grid-cols-2 gap-2 text-[11px]">
                                <div><dt className="text-slate-600">Cluster</dt><dd className="truncate text-slate-300">{clusterNameById[item.clusterId] || item.clusterId || '—'}</dd></div>
                                <div><dt className="text-slate-600">Storage volume</dt><dd className="truncate text-slate-300">{volumeNameById[item.storageVolumeId] || item.storageVolumeId || '—'}</dd></div>
                                <div className="col-span-2"><dt className="text-slate-600">Progress</dt><dd className="text-slate-300">{item.status === 'ready' ? 'Complete' : nodeProgressSummary(item)}</dd></div>
                            </dl>
                            <div className="mt-3 border-t border-slate-800/60 pt-2">
                                <RowActions item={item} busy={busy} onRetry={onRetry} onViewLogs={onViewLogs} onDelete={onDelete} />
                            </div>
                        </div>
                    );
                })}
            </div>
        </>
    );
}

export default ModelCacheTable;
