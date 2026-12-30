const path = require('path');
const assert = require('node:assert/strict');
const { tests } = require('@iobroker/testing');

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('Object hierarchy', getHarness => {
            it('has all static parent objects after installation', async () => {
                const harness = getHarness();
                const { instanceObjects } = require('../io-package.json');
                for (const object of instanceObjects.filter(object => object.type === 'state')) {
                    const parts = object._id.split('.');
                    for (let i = 1; i < parts.length; i++) {
                        const id = `synology.0.${parts.slice(0, i).join('.')}`;
                        assert.equal((await harness.objects.getObjectAsync(id))?.type, 'channel', id);
                    }
                }
            });

            it('repairs missing legacy parents on startup even without a NAS', async function () {
                this.timeout(60000);
                const harness = getHarness();
                // An unreachable loopback endpoint, never a real NAS or real credentials.
                await harness.changeAdapterConfig('synology', { native: { host: '127.0.0.1', port: '1', smart_over_ssh: false } });
                const children = [
                    'DiskStationManager.hdd_info.drive_1.smart.Temperature_Celsius',
                    'DiskStationManager.vol_info.volume_1.free_size',
                    'FileStation.info.items.example',
                    'SurveillanceStation.cameras.Test camera.status',
                    'HyperBackup.tasks.42.status',
                    'AudioStation.players.example_player.online',
                ];
                const savedObjects = new Map();
                const savedStates = new Map();
                for (const localId of children) {
                    const id = `synology.0.${localId}`;
                    await harness.objects.setObjectAsync(id, {
                        _id: id, type: 'state',
                        common: { name: 'Custom test name', type: 'number', role: 'value', read: true, write: false, custom: { 'history.0': { enabled: true } } },
                        native: { test: true },
                        acl: { owner: 'system.user.admin', ownerGroup: 'system.group.administrator', object: 0x644, state: 0x600 },
                    });
                    await harness.states.setStateAsync(id, { val: 123, ack: true });
                    savedObjects.set(id, await harness.objects.getObjectAsync(id));
                    savedStates.set(id, await harness.states.getStateAsync(id));
                }
                const customFolder = 'synology.0.DiskStationManager.hdd_info';
                await harness.objects.setObjectAsync(customFolder, {
                    _id: customFolder, type: 'folder', common: { name: 'Custom disks folder' }, native: { test: true },
                    acl: { owner: 'system.user.admin', ownerGroup: 'system.group.administrator', object: 0x600 },
                });
                const savedFolder = await harness.objects.getObjectAsync(customFolder);
                await harness.startAdapterAndWait();
                const deadline = Date.now() + 15000;
                while (!(await harness.states.getStateAsync('synology.0.info.firstStartCompleted')) && Date.now() < deadline) {
                    await new Promise(resolve => setTimeout(resolve, 100));
                }
                assert.ok(await harness.states.getStateAsync('synology.0.info.firstStartCompleted'), 'startup repair did not complete');
                for (const localId of children) {
                    const parts = localId.split('.');
                    for (let i = 1; i < parts.length; i++) {
                        const id = `synology.0.${parts.slice(0, i).join('.')}`;
                        assert.ok(['channel', 'folder'].includes((await harness.objects.getObjectAsync(id))?.type), id);
                    }
                    const id = `synology.0.${localId}`;
                    assert.deepEqual(await harness.objects.getObjectAsync(id), savedObjects.get(id));
                    assert.deepEqual(await harness.states.getStateAsync(id), savedStates.get(id));
                }
                assert.deepEqual(await harness.objects.getObjectAsync(customFolder), savedFolder);
                await harness.stopAdapter();
            });
        });
    },
});
