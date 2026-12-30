const assert = require('node:assert/strict');
const { ObjectHierarchy } = require('../build/lib/objectHierarchy.js');
const { instanceObjects } = require('../io-package.json');

const roots = new Set(['DiskStationManager', 'FileStation', 'SurveillanceStation', 'HyperBackup', 'AudioStation']);
const leaf = (name) => ({ type: 'state', common: { name, type: 'number', role: 'value', custom: { 'history.0': { enabled: true } } }, native: { test: true }, acl: { object: 0x644, state: 0x600 } });
const folder = { type: 'folder', common: { name: 'custom group' }, native: { customized: true }, acl: { object: 0x600 } };
function fixture(existing = {}) {
    const calls = [];
    const objects = new Map(Object.entries(existing));
    const adapter = {
        namespace: 'synology.0',
        async getAdapterObjectsAsync() { return Object.fromEntries([...objects].map(([id, object]) => [`synology.0.${id}`, object])); },
        async setObjectNotExistsAsync(id, object) {
            calls.push(id);
            if (!objects.has(id)) objects.set(id, object);
        },
    };
    return { hierarchy: new ObjectHierarchy(adapter), calls, objects, adapter };
}

describe('Synology object hierarchy', () => {
    it('declares all static ancestors before the states which use them', () => {
        const byId = new Map(instanceObjects.map((object, index) => [object._id, { object, index }]));
        for (const [id, { object, index }] of byId) {
            if (object.type !== 'state') continue;
            const parts = id.split('.');
            for (let i = 1; i < parts.length; i++) {
                const parentId = parts.slice(0, i).join('.');
                const parent = byId.get(parentId);
                assert.ok(parent, `Missing ${parentId} for ${id}`);
                assert.ok(['channel', 'device', 'folder'].includes(parent.object.type));
                assert.ok(parent.index < index);
            }
        }
    });

    it('creates every missing discovered ancestor top-down without altering existing groups', async () => {
        const { hierarchy, calls, objects } = fixture({ 'DiskStationManager': folder });
        await hierarchy.ensureParents('DiskStationManager.hdd_info.drive_1.smart.Temperature_Celsius');
        await hierarchy.ensureParents('DiskStationManager.hdd_info.drive_1.smart.Power_On_Hours');
        assert.deepEqual(calls, ['DiskStationManager', 'DiskStationManager.hdd_info', 'DiskStationManager.hdd_info.drive_1', 'DiskStationManager.hdd_info.drive_1.smart']);
        assert.strictEqual(objects.get('DiskStationManager'), folder);
        assert.equal(objects.get('DiskStationManager.hdd_info.drive_1.smart').common.name, 'SMART');
        assert.equal(objects.size, 4);
        await hierarchy.ensureChannel('AudioStation.players.example_player', 'Test speaker', { id: 'Test speaker' });
        assert.deepEqual(objects.get('AudioStation.players.example_player'), { type: 'channel', common: { name: 'Test speaker' }, native: { id: 'Test speaker' } });
    });

    it('repairs previously created station objects before polling without changing leaves or existing parent types', async () => {
        const legacy = {
            'DiskStationManager.hdd_info.drive_1.temperature': leaf('Temperature'),
            'DiskStationManager.vol_info.volume_1.free_size': leaf('Capacity'),
            'FileStation.info.items.example': leaf('File count'),
            'SurveillanceStation.cameras.Test camera.status': leaf('Camera status'),
            'SurveillanceStation': folder,
            'HyperBackup.tasks.42.status': leaf('Backup status'),
            'FileStation.info': leaf('Existing legacy state'),
            'unknown.group.value': leaf('Unrelated custom state'),
        };
        const { hierarchy, calls, objects } = fixture(legacy);
        await hierarchy.repairExisting(roots);
        for (const [id, object] of Object.entries(legacy)) assert.strictEqual(objects.get(id), object);
        for (const id of [
            'DiskStationManager', 'DiskStationManager.hdd_info', 'DiskStationManager.hdd_info.drive_1',
            'DiskStationManager.vol_info', 'DiskStationManager.vol_info.volume_1', 'FileStation', 'FileStation.info.items',
            'SurveillanceStation.cameras', 'SurveillanceStation.cameras.Test camera', 'HyperBackup', 'HyperBackup.tasks', 'HyperBackup.tasks.42',
        ]) assert.equal(objects.get(id)?.type, 'channel', id);
        assert.ok(!calls.includes('SurveillanceStation'));
        assert.ok(!calls.includes('FileStation.info'));
        assert.ok(!calls.some(id => id.startsWith('unknown')));
        const count = calls.length;
        await hierarchy.repairExisting(roots);
        assert.equal(calls.length, count);
    });

    it('coalesces overlapping discovery paths and retries failed parent creation', async () => {
        const { hierarchy, calls, adapter } = fixture();
        const create = adapter.setObjectNotExistsAsync;
        let rejectOnce = true;
        adapter.setObjectNotExistsAsync = async (id, object) => {
            if (rejectOnce && id === 'SurveillanceStation.cameras') {
                rejectOnce = false;
                throw new Error('test DB failure');
            }
            await create(id, object);
        };
        await assert.rejects(hierarchy.ensureParents('SurveillanceStation.cameras.Test camera.status'), /test DB failure/);
        await Promise.all([
            hierarchy.ensureParents('SurveillanceStation.cameras.Test camera.status'),
            hierarchy.ensureParents('SurveillanceStation.cameras.Test camera.enabled'),
        ]);
        assert.deepEqual(calls, ['SurveillanceStation', 'SurveillanceStation.cameras', 'SurveillanceStation.cameras.Test camera']);
    });
});
