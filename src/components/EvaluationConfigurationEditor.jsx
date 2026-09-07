import OptimizationConfiguration from './OptimizationConfiguration';
import { Pencil } from 'lucide-react';

export default function EvaluationConfigurationEditor({ onEditSetup, busy, ...props }) {
    const context = props.sharedContext;
    return (
        <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl border border-slate-800 bg-slate-950/45 px-4 py-3 text-xs">
                <span><span className="text-slate-500">Model:</span> {context.model}</span>
                <span><span className="text-slate-500">Cluster:</span> {context.cluster.name || context.cluster.id}</span>
                <span><span className="text-slate-500">Runtime:</span> {context.modelServer}</span>
                <span className="min-w-0 break-all"><span className="text-slate-500">Image:</span> {context.image}</span>
                <button type="button" disabled={busy} onClick={onEditSetup} className="ml-auto inline-flex shrink-0 items-center gap-1 text-cyan-300 hover:text-cyan-200"><Pencil className="h-3 w-3" />Edit setup</button>
            </div>
            <div data-evaluation-configuration-editor className="evaluation-configuration-editor">
                <OptimizationConfiguration {...props} embedded />
            </div>
        </div>
    );
}
