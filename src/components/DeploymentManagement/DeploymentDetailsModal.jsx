import { Modal } from '../ui/Modal';
import {
    deploymentEndpoint,
    deploymentKind,
    deploymentTitle,
    formatTimestamp,
    statusLabel,
    statusTone,
} from './deploymentPresentation';

function Fact({ label, value, mono }) {
    return (
        <div className="min-w-0">
            <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-500">{label}</dt>
            <dd className={`mt-0.5 break-words text-xs text-slate-200 ${mono ? 'font-mono text-[11px]' : ''}`}>{value || '—'}</dd>
        </div>
    );
}

export function DeploymentDetailsModal({ deployment, clusterNameById = {}, onClose }) {
    if (!deployment) return null;
    return (
        <Modal isOpen onClose={onClose} title={deploymentTitle(deployment)} subtitle="Deployment details" size="lg">
            <div className="flex flex-col gap-4">
                <div className="flex items-center gap-2">
                    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${statusTone(deployment.status)}`}>
                        {statusLabel(deployment.status)}
                    </span>
                    <span className="font-mono text-[11px] text-slate-500">{deployment.pending ? 'Execution pending' : deployment.execution_id}</span>
                </div>

                <div>
                    <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Description</div>
                    <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-slate-300">
                        {deployment.description || 'No description'}
                    </p>
                </div>

                <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Fact label="Model" value={deployment.model} />
                    <Fact label="Type" value={deploymentKind(deployment)} />
                    <Fact label="Cluster" value={clusterNameById[deployment.cluster_id] || deployment.cluster_id} />
                    <Fact label="Namespace" value={deployment.namespace} mono />
                    <Fact label="Image" value={deployment.image} mono />
                    <Fact label="Replicas" value={deployment.replicas ?? '—'} />
                    <Fact label="Tensor parallel size" value={deployment.tensor_parallel_size ?? '—'} />
                    <Fact label="Preserve deployment" value={deployment.preserve_deployment ? 'Yes' : 'No'} />
                    <Fact label="Endpoint" value={deploymentEndpoint(deployment)} mono />
                    <Fact label="Cluster session" value={deployment.cluster_session_id} mono />
                    <Fact label="Created" value={formatTimestamp(deployment.created_at)} />
                    <Fact label="Updated" value={formatTimestamp(deployment.updated_at)} />
                </dl>

                <p className="rounded-lg border border-slate-800/60 bg-slate-900/40 px-3 py-2 text-[11px] text-slate-500">
                    {deployment.pending
                        ? 'Prism is rendering the deployment and creating its execution record. This row refreshes automatically once the Kubernetes execution is available.'
                        : 'Runtime configuration is immutable. Model, namespace, image, topology, endpoint, and cluster cannot be edited here.'}
                </p>
            </div>
        </Modal>
    );
}

export default DeploymentDetailsModal;
