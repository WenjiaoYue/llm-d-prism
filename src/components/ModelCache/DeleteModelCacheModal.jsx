import { useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Modal } from '../ui/Modal';
import { Button } from '../ui/Button';
import { errorMessage, sourceDisplayName } from './modelCachePresentation';

export function DeleteModelCacheModal({ entry, onCancel, onDelete }) {
    const [deleting, setDeleting] = useState(false);
    const [error, setError] = useState('');
    const confirmRef = useRef(null);

    useEffect(() => {
        confirmRef.current?.focus();
    }, []);

    if (!entry) return null;

    const submit = async (event) => {
        event.preventDefault();
        if (deleting) return;
        setDeleting(true);
        setError('');
        try {
            await onDelete();
        } catch (failure) {
            setError(errorMessage(failure, 'Failed to delete cached model'));
            setDeleting(false);
        }
    };

    return (
        <Modal
            isOpen
            onClose={deleting ? undefined : onCancel}
            title="Delete cached model"
            subtitle={sourceDisplayName(entry)}
            closeOnBackdrop={!deleting}
            closeOnEscape={!deleting}
            footer={
                <>
                    <Button variant="secondary" onClick={onCancel} disabled={deleting}>Cancel</Button>
                    <Button ref={confirmRef} type="submit" form="delete-model-cache-form" variant="danger" isLoading={deleting}>
                        {deleting ? 'Deleting' : 'Delete cached model'}
                    </Button>
                </>
            }
        >
            <form id="delete-model-cache-form" onSubmit={submit} className="flex flex-col gap-4">
                <div className="flex gap-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2.5">
                    <AlertTriangle size={16} className="mt-0.5 shrink-0 text-rose-300" aria-hidden="true" />
                    <p className="text-xs leading-relaxed text-rose-100">
                        This removes only this model&apos;s files (<code className="rounded bg-rose-950/40 px-1 py-0.5">{entry.cachePath}</code>) from the
                        storage volume. Other cached models on the same volume are not affected, and the storage
                        volume itself is not deleted.
                    </p>
                </div>

                {error && (
                    <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                        {error}
                    </p>
                )}
            </form>
        </Modal>
    );
}

export default DeleteModelCacheModal;
