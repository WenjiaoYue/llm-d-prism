import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import OptimizationConfiguration from './OptimizationConfiguration';
import { ArrowLeft, Pencil } from 'lucide-react';

function setReactInputValue(input, value) {
    const prototype = input instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
}

function SweepAssist({ input, presets, description }) {
    return createPortal(<div className="mt-2"><div className="flex flex-wrap items-center gap-1.5"><span className="mr-1 text-[9px] text-slate-500">Quick select</span>{presets.map((value) => <button key={value} type="button" onClick={() => setReactInputValue(input, value)} className="rounded-md border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-[9px] text-slate-300 hover:border-cyan-400 hover:text-cyan-200">{value}</button>)}</div><p className="mt-1.5 text-[9px] leading-4 text-slate-500">{description}</p></div>, input.parentElement);
}

function ParameterEditor({ textarea }) {
    const [rows, setRows] = useState([]);
    const sync = (next) => {
        setRows(next);
        setReactInputValue(textarea, JSON.stringify(next.map(({ key, value }) => ({ target: 'both', kind: 'argument', name: key, value }))));
    };
    return createPortal(<div className="mt-2 space-y-2"><div className="flex items-center justify-between gap-2"><p className="text-[9px] text-slate-500">Prism converts each key/value row to JSON automatically.</p><button type="button" onClick={() => sync([...rows, { key: '', value: '' }])} className="rounded-md border border-cyan-500/40 px-2 py-1 text-[9px] font-semibold text-cyan-200">+ Add parameter</button></div>{rows.map((row, index) => <div key={index} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-2"><input aria-label={`Parameter key ${index + 1}`} value={row.key} placeholder="Parameter key" onChange={(event) => sync(rows.map((item, itemIndex) => itemIndex === index ? { ...item, key: event.target.value } : item))} className="h-9 border border-slate-700 bg-slate-950 px-2 font-mono text-xs text-slate-100 outline-none focus:border-cyan-500" /><input aria-label={`Parameter value ${index + 1}`} value={row.value} placeholder="Parameter value" onChange={(event) => sync(rows.map((item, itemIndex) => itemIndex === index ? { ...item, value: event.target.value } : item))} className="h-9 border border-slate-700 bg-slate-950 px-2 font-mono text-xs text-slate-100 outline-none focus:border-cyan-500" /><button type="button" onClick={() => sync(rows.filter((_, itemIndex) => itemIndex !== index))} className="border border-slate-700 px-2 text-[9px] text-slate-400 hover:border-red-500/50 hover:text-red-300">Remove</button></div>)}{!rows.length && <button type="button" onClick={() => sync([{ key: '', value: '' }])} className="w-full border border-dashed border-slate-700 px-3 py-3 text-[10px] text-slate-500 hover:border-cyan-500/50 hover:text-cyan-200">Add the first parameter</button>}</div>, textarea.parentElement);
}

export default function EvaluationConfigurationEditor({ onEditSetup, busy, ...props }) {
    const context = props.sharedContext;
    const editorRef = useRef(null);
    const nextActionRef = useRef(null);
    const [controls, setControls] = useState({});

    useEffect(() => {
        if (!controls.generatedYaml) return;
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
            nextActionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
        }));
    }, [controls.generatedYaml]);

    useEffect(() => {
        const updateControls = () => {
            const root = editorRef.current;
            if (!root) return;
            const labels = [...root.querySelectorAll('label')];
            const findInput = (text) => labels.find((label) => label.textContent.includes(text))?.querySelector('input');
            const parameterLabel = labels.find((label) => label.textContent.includes('Additional custom parameters'));
            const textarea = parameterLabel?.querySelector('textarea');
            if (textarea) {
                textarea.classList.add('hidden');
                const title = parameterLabel.querySelector('span');
                // Assigning textContent replaces the text node even when the text
                // is unchanged. Since this callback runs from a MutationObserver,
                // an unconditional assignment creates a self-sustaining mutation
                // loop as soon as a guide (notably P/D) renders this field.
                if (title && title.textContent !== 'Additional custom parameters') {
                    title.textContent = 'Additional custom parameters';
                }
                const help = textarea.nextElementSibling;
                if (help) help.classList.add('hidden');
            }
            setControls((current) => {
                const next = {
                    replicas: findInput('Replica variants'),
                    tp: findInput('TP variants'),
                    prefillReplicas: findInput('Prefill replica variants'),
                    prefillTp: findInput('Prefill TP variants'),
                    textarea,
                    generatedYaml: root.querySelector('textarea[aria-label="Generated YAML"]'),
                };
                return Object.keys(next).every((key) => current[key] === next[key]) ? current : next;
            });
        };
        updateControls();
        const observer = new MutationObserver(updateControls);
        if (editorRef.current) observer.observe(editorRef.current, { childList: true, subtree: true });
        return () => observer.disconnect();
    }, []);

    return (
        <div className="space-y-3">
            {props.onCancel && <button type="button" disabled={busy} onClick={props.onCancel} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-3 py-2 text-xs text-slate-300 hover:border-cyan-500/40 hover:text-cyan-200"><ArrowLeft className="h-3.5 w-3.5" />Back to configurations</button>}
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl border border-slate-800 bg-slate-950/45 px-4 py-3 text-xs">
                <span><span className="text-slate-500">Model:</span> {context.model}</span>
                <span><span className="text-slate-500">Cluster:</span> {context.cluster.name || context.cluster.id}</span>
                <span><span className="text-slate-500">Runtime:</span> {context.modelServer}</span>
                <span className="min-w-0 break-all"><span className="text-slate-500">Image:</span> {context.image}</span>
                {onEditSetup && <button type="button" disabled={busy} onClick={onEditSetup} title="Edit setup" aria-label="Edit setup" className="ml-auto inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-cyan-300 hover:bg-cyan-500/10 hover:text-cyan-200"><Pencil className="h-3.5 w-3.5" /></button>}
            </div>
            <div ref={editorRef} data-evaluation-configuration-editor className="evaluation-configuration-editor">
                <OptimizationConfiguration {...props} embedded />
                {!props.singleConfiguration && controls.replicas && <SweepAssist input={controls.replicas} presets={['1', '1,2', '1,2,3']} description="Serving pod counts. Choose one preset or type comma-separated positive integers." />}
                {!props.singleConfiguration && controls.tp && <SweepAssist input={controls.tp} presets={['1', '1,2', '1,2,4']} description="Accelerators per pod. Replica and TP selections are combined automatically." />}
                {!props.singleConfiguration && controls.prefillReplicas && <SweepAssist input={controls.prefillReplicas} presets={['1', '1,2', '1,2,3']} description="Prefill pod counts to compare." />}
                {controls.textarea && <ParameterEditor textarea={controls.textarea} />}
            </div>
            <div ref={nextActionRef} aria-hidden="true" className="h-px" />
        </div>
    );
}
