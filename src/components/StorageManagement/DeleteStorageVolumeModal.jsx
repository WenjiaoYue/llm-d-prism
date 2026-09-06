import { useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Modal } from '../ui/Modal';
import { Button } from '../ui/Button';
import { errorMessage, volumeLocation, volumeTitle } from './storagePresentation';

export function DeleteStorageVolumeModal({ volume, onCancel, onDelete }) {
    const [deleting, setDeleting] = useState(false);
    const [error, setError] = useState('');
    const confirmRef = useRef(null);

    useEffect(() => {
        confirmRef.current?.focus();
    }, []);

    if (!volume) return null;

    const submit = async (event) => {
        event.preventDefault();
        if (deleting) return;
        setDeleting(true);
        setError('');
        try {
            await onDelete();
        } catch (failure) {
            setError(errorMessage(failure, 'Failed to delete storage volume'));
            setDeleting(false);
        }
    };

    return (
        <Modal
            isOpen
            onClose={deleting ? undefined : onCancel}
            title="Delete storage volume"
            subtitle={volumeTitle(volume)}
            closeOnBackdrop={!deleting}
            closeOnEscape={!deleting}
            footer={
                <>
                    <Button variant="secondary" onClick={onCancel} disabled={deleting}>Cancel</Button>
                    <Button ref={confirmRef} type="submit" form="delete-storage-volume-form" variant="danger" isLoading={deleting}>
                        {deleting ? 'Deleting' : 'Delete storage volume'}
                    </Button>
                </>
            }
        >
            <form id="delete-storage-volume-form" onSubmit={submit} className="flex flex-col gap-4">
                <div className="flex gap-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2.5">
                    <AlertTriangle size={16} className="mt-0.5 shrink-0 text-rose-300" aria-hidden="true" />
                    <p className="text-xs leading-relaxed text-rose-100">
                        This deletes the PersistentVolumeClaim{volume.pvcName ? ` "${volume.pvcName}"` : ''}
                        {volume.pvName ? ` and PersistentVolume "${volume.pvName}"` : ''} from Kubernetes.
                        Data on the underlying disk/NFS export is <strong>not</strong> deleted automatically
                        (reclaim policy: Retain) — clean it up manually if needed.
                    </p>
                </div>

                <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                    <div>
                        <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Type</dt>
                        <dd className="mt-0.5 text-slate-300">{volume.kind}</dd>
                    </div>
                    <div className="sm:col-span-2">
                        <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Location</dt>
                        <dd className="mt-0.5 break-all font-mono text-[11px] text-slate-300">{volumeLocation(volume)}</dd>
                    </div>
                </dl>

                {error && (
                    <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                        {error}
                    </p>
                )}
            </form>
        </Modal>
    );
}

export default DeleteStorageVolumeModal;
