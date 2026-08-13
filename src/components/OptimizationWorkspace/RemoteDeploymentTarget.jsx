import React from 'react';
import { Label, Select } from '../ui';

export default function RemoteDeploymentTarget({
    target, setTarget,
}) {
    return (
        <div><Label>Select cluster node</Label><Select value={target.nodeSelection || 'current-server'} onChange={(event) => setTarget({ ...target, nodeSelection: event.target.value })}><option value="current-server">Current Prism server</option></Select></div>
    );
}
