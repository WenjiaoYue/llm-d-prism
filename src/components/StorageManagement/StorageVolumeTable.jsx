import { Loader2, Trash2 } from 'lucide-react';
import {
    capacityLabel,
    deletionBlockedReason,
    kindLabel,
    purposeLabel,
    shortId,
    statusDotClass,
    statusLabel,
    volumeLocation,
    volumeTitle,
} from './storagePresentation';

function StatusDot({ status }) {
    return (
        <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full motion-safe:animate-pulse [animation-duration:2.4s] ${statusDotClass(status)}`}
            title={statusLabel(status)}
            aria-label={statusLabel(status)}
        />
    );
}

function PurposeBadges({ purposes }) {
    if (!Array.isArray(purposes) || purposes.length === 0) return null;
    return (
        <div className="mt-1 flex flex-wrap gap-1">
            {purposes.map((purpose) => (
                <span
                    key={purpose}
                    className="inline-flex items-center rounded-full border border-sky-400/30 bg-sky-400/10 px-1.5 py-0.5 text-[10px] text-sky-200"
                >
                    {purposeLabel(purpose)}
                </span>
            ))}
        </div>
    );
}

function RowActions({ item, busy, onDelete }) {
    const blocked = deletionBlockedReason(item);
    const name = volumeTitle(item);
    return (
        <div className="flex items-center justify-end gap-1">
            {busy && <Loader2 size={14} className="mr-1 animate-spin text-cyan-300" aria-hidden="true" />}
            <button
                type="button"
                onClick={() => onDelete(item)}
                disabled={busy || Boolean(blocked)}
                aria-label={`Delete ${name}`}
                title={blocked || 'Delete storage volume'}
                className="rounded-lg p-1.5 text-slate-400 transition hover:bg-rose-500/10 hover:text-rose-300 disabled:opacity-40"
            >
                <Trash2 size={14} />
            </button>
        </div>
    );
}

export function StorageVolumeTable({ items, mutatingId, clusterNameById = {}, onDelete }) {
    return (
        <>
            {/* Desktop table */}
            <div className="hidden overflow-x-auto rounded-xl border border-slate-800/60 lg:block">
                <table className="w-full min-w-[56rem] border-collapse text-left text-xs">
                    <thead className="bg-slate-950/60 text-slate-400">
                        <tr>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Name</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Type</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Cluster</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Location</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">Capacity</th>
                            <th scope="col" className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider">In use by</th>
                            <th scope="col" className="px-4 py-3 text-right text-[10px] font-semibold uppercase tracking-wider">Actions</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                        {items.map((item) => {
                            const busy = mutatingId === item.id;
                            const inUseCount = Number(item.inUseCount || 0);
                            return (
                                <tr key={item.id} aria-busy={busy} className="align-top transition-colors hover:bg-slate-800/40">
                                    <td className="max-w-[240px] px-4 py-3">
                                        <div className="flex items-center gap-2">
                                            <StatusDot status={item.status} />
                                            <span className="truncate font-semibold text-slate-100" title={volumeTitle(item)}>
                                                {volumeTitle(item)}
                                            </span>
                                        </div>
                                        <div className="mt-1 font-mono text-[10px] text-slate-600">#{shortId(item.id)}</div>
                                        {item.status === 'failed' && item.failureDetail && (
                                            <div className="mt-0.5 line-clamp-2 text-[11px] text-rose-300" title={item.failureDetail}>
                                                {item.failureDetail}
                                            </div>
                                        )}
                                        <PurposeBadges purposes={item.purposes} />
                                    </td>
                                    <td className="px-4 py-3 text-slate-400">{kindLabel(item.kind)}</td>
                                    <td className="max-w-[160px] truncate px-4 py-3 text-slate-300" title={item.clusterId || ''}>
                                        {clusterNameById[item.clusterId] || item.clusterId || '—'}
                                    </td>
                                    <td className="max-w-[240px] truncate px-4 py-3 font-mono text-[11px] text-slate-400" title={volumeLocation(item)}>
                                        {volumeLocation(item)}
                                    </td>
                                    <td className="px-4 py-3 text-slate-300">{capacityLabel(item)}</td>
                                    <td className="px-4 py-3">
                                        {inUseCount > 0 ? (
                                            <span
                                                className="inline-flex items-center rounded-full border border-cyan-400/30 bg-cyan-400/10 px-2 py-0.5 text-[11px] text-cyan-200"
                                                title="Referenced by active deployment execution(s)"
                                            >
                                                {inUseCount} deployment{inUseCount === 1 ? '' : 's'}
                                            </span>
                                        ) : (
                                            <span className="text-slate-600">—</span>
                                        )}
                                    </td>
                                    <td className="px-4 py-3">
                                        <RowActions item={item} busy={busy} onDelete={onDelete} />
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
                    const inUseCount = Number(item.inUseCount || 0);
                    return (
                        <div key={item.id} aria-busy={busy} className="rounded-xl border border-slate-800/60 bg-slate-950/40 p-3">
                            <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                    <div className="flex items-center gap-2">
                                        <StatusDot status={item.status} />
                                        <span className="truncate text-sm font-semibold text-slate-100">{volumeTitle(item)}</span>
                                    </div>
                                    <div className="mt-0.5 text-[11px] text-slate-500">{kindLabel(item.kind)}</div>
                                    <PurposeBadges purposes={item.purposes} />
                                </div>
                            </div>
                            <dl className="mt-3 grid grid-cols-2 gap-2 text-[11px]">
                                <div><dt className="text-slate-600">Cluster</dt><dd className="truncate text-slate-300">{clusterNameById[item.clusterId] || item.clusterId || '—'}</dd></div>
                                <div><dt className="text-slate-600">Capacity</dt><dd className="truncate text-slate-300">{capacityLabel(item)}</dd></div>
                                <div className="col-span-2"><dt className="text-slate-600">Location</dt><dd className="truncate font-mono text-slate-300">{volumeLocation(item)}</dd></div>
                                <div className="col-span-2"><dt className="text-slate-600">In use by</dt><dd className="text-slate-300">{inUseCount > 0 ? `${inUseCount} deployment${inUseCount === 1 ? '' : 's'}` : '—'}</dd></div>
                            </dl>
                            <div className="mt-3 border-t border-slate-800/60 pt-2">
                                <RowActions item={item} busy={busy} onDelete={onDelete} />
                            </div>
                        </div>
                    );
                })}
            </div>
        </>
    );
}

export default StorageVolumeTable;
