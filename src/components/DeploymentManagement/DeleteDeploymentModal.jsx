import { useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Modal } from '../ui/Modal';
import { Button } from '../ui/Button';
import { Checkbox, Input, Label } from '../ui/FormControls';
import {
    deleteConfirmationPhrase,
    deletionBlockedReason,
    deploymentTitle,
    errorMessage,
} from './deploymentPresentation';

export function DeleteDeploymentModal({ deployment, onCancel, onDelete }) {
    const [confirmation, setConfirmation] = useState('');
    const [deleteNamespace, setDeleteNamespace] = useState(true);
    const [deleting, setDeleting] = useState(false);
    const [error, setError] = useState('');
    const inputRef = useRef(null);

    useEffect(() => {
        inputRef.current?.focus();
    }, []);

    if (!deployment) return null;

    const phrase = deleteConfirmationPhrase(deployment);
    const blocked = deletionBlockedReason(deployment);
    const confirmed = confirmation.trim() === phrase;

    const submit = async (event) => {
        event.preventDefault();
        if (!confirmed || blocked || deleting) return;
        setDeleting(true);
        setError('');
        try {
            await onDelete({ deleteNamespace });
        } catch (failure) {
            setError(errorMessage(failure, 'Failed to delete deployment'));
            setDeleting(false);
        }
    };

    return (
        <Modal
            isOpen
            onClose={deleting ? undefined : onCancel}
            title="Delete deployment"
            subtitle={deploymentTitle(deployment)}
            closeOnBackdrop={!deleting}
            closeOnEscape={!deleting}
            footer={
                <>
                    <Button variant="secondary" onClick={onCancel} disabled={deleting}>Cancel</Button>
                    <Button
                        type="submit"
                        form="delete-deployment-form"
                        variant="danger"
                        isLoading={deleting}
                        disabled={!confirmed || Boolean(blocked)}
                    >
                        {deleting ? 'Deleting' : 'Delete deployment'}
                    </Button>
                </>
            }
        >
            <form id="delete-deployment-form" onSubmit={submit} className="flex flex-col gap-4">
                <div className="flex gap-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2.5">
                    <AlertTriangle size={16} className="mt-0.5 shrink-0 text-rose-300" aria-hidden="true" />
                    <p className="text-xs leading-relaxed text-rose-100">
                        Prism uninstalls deployment monitoring and permanently removes this deployment record.
                        This action cannot be undone.
                    </p>
                </div>

                <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                    <div>
                        <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Execution ID</dt>
                        <dd className="mt-0.5 break-all font-mono text-[11px] text-slate-300">{deployment.execution_id}</dd>
                    </div>
                    <div>
                        <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Cluster</dt>
                        <dd className="mt-0.5 break-all text-slate-300">{deployment.cluster_id || '—'}</dd>
                    </div>
                    <div className="sm:col-span-2">
                        <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Namespace</dt>
                        <dd className="mt-0.5 break-all font-mono text-[11px] text-slate-300">{deployment.namespace || '—'}</dd>
                    </div>
                </dl>

                {!blocked && (
                    <div className="rounded-lg border border-slate-700/70 bg-slate-800/40 px-3 py-2.5">
                        <Checkbox
                            id="delete-namespace"
                            checked={deleteNamespace}
                            onChange={(event) => setDeleteNamespace(event.target.checked)}
                            disabled={deleting}
                            label="Also delete the Kubernetes namespace"
                        />
                        <p className="mt-1.5 pl-6 text-[11px] leading-relaxed text-slate-400">
                            When checked, Prism also deletes namespace{' '}
                            <span className="font-mono text-slate-300">{deployment.namespace || '—'}</span> and all
                            resources in it. Leave unchecked to remove only this record and keep the namespace intact.
                        </p>
                    </div>
                )}

                {blocked ? (
                    <p role="alert" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                        {blocked}
                    </p>
                ) : (
                    <div>
                        <Label htmlFor="delete-confirmation">
                            Type <span className="font-mono text-slate-300">{phrase}</span> to confirm
                        </Label>
                        <Input
                            id="delete-confirmation"
                            ref={inputRef}
                            value={confirmation}
                            onChange={(event) => setConfirmation(event.target.value)}
                            autoComplete="off"
                            disabled={deleting}
                        />
                    </div>
                )}

                {error && (
                    <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                        {error}
                    </p>
                )}
            </form>
        </Modal>
    );
}

export default DeleteDeploymentModal;
