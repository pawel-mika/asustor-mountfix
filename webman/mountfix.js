/**
 * MountFix Actions
 */
Ext.define('AS.ARC.apps.MountFix.Actions', {
    // Paths to API (adjust if folder name is different)
    configApiUrl: AS.ARC.util.getUserAppsPath() + 'MountFix/' + 'config.cgi',
    validateApiUrl: AS.ARC.util.getUserAppsPath() + 'MountFix/' + 'validate.cgi',
    migrateApiUrl: AS.ARC.util.getUserAppsPath() + 'MountFix/' + 'migrate.cgi',
    mountApiUrl: AS.ARC.util.getUserAppsPath() + 'MountFix/' + 'mount.cgi',
    helpDocUrl: 'https://github.com/pawel-mika/asustor-mountfix#readme',

    cgiConfig: {}, // Placeholder for config loaded from CGI

    selectedApp: null, // Currently selected app in the grid

    getSelectedVolume: function () {
        return this.win.down('combo[name=targetVolume]')?.getValue() ?? null;
    },

    // refresh ui elements related to actions based on current state (like selected app)
    updateActionsUI: function () {
        var btnCopyToTarget = this.win.down('#btnCopyToTarget');
        var btnMount = this.win.down('#btnMount');
        var btnUnmount = this.win.down('#btnUnmount');
        var btnSyncBack = this.win.down('#btnSyncBack');
        var btnDeleteTarget = this.win.down('#btnDeleteTarget');
        var actionHint = this.win.down('#actionHint');
        if (!btnCopyToTarget) return;

        const validating = (this._validatingCount || 0) > 0;
        if (this.selectedApp) {
            const mounted = !!this.selectedApp.get('mounted');
            const running = !!this.selectedApp.get('enabled');
            const existsInTarget = !!this.selectedApp.get('existsInTarget');
            const configured = !!(this.selectedApp.get('configured') || this.selectedApp.get('selected'));
            const appName = this.selectedApp.get('name');
            btnCopyToTarget.setText('Copy to target: ' + appName);
            // All actions (Copy, Mount, Unmount, Sync, Delete) require validation to finish and the app to be stopped
            btnCopyToTarget.setDisabled(validating || running || mounted);
            btnMount.setDisabled(validating || running || !existsInTarget || mounted);
            btnUnmount.setDisabled(validating || running || !mounted);
            btnSyncBack.setDisabled(validating || running || !existsInTarget || mounted);
            if (btnDeleteTarget) {
                btnDeleteTarget.setDisabled(validating || running || mounted || !existsInTarget || configured);
            }
            if (actionHint) {
                if (validating) {
                    actionHint.update('Validating configuration... actions are temporarily disabled.');
                } else if (running) {
                    actionHint.update(
                        'Stop <b>' +
                            Ext.String.htmlEncode(appName) +
                            '</b> in AppCentral first to copy, mount, unmount, sync back, or delete target.',
                    );
                } else if (!mounted && existsInTarget && configured) {
                    actionHint.update(
                        'Uncheck <b>Boot</b> and click <b>Apply</b> before deleting the target copy of <b>' +
                            Ext.String.htmlEncode(appName) +
                            '</b>.',
                    );
                } else {
                    actionHint.update('&nbsp;');
                }
            }
        } else {
            btnCopyToTarget.setText('Copy to target');
            btnCopyToTarget.disable();
            btnMount.disable();
            btnUnmount.disable();
            btnSyncBack.disable();
            if (btnDeleteTarget) {
                btnDeleteTarget.disable();
            }
            if (actionHint) {
                actionHint.update('&nbsp;');
            }
        }
    },

    updateStatus: function (message, isError, persist) {
        var statusCont = this.win.down('#statusInfo');
        if (!statusCont) return;

        if (this._statusFadeTimer) {
            clearTimeout(this._statusFadeTimer);
            this._statusFadeTimer = null;
        }

        if (!message) {
            statusCont.update('');
            return;
        }

        var color = isError ? '#cc0000' : '#007dff';
        var icon = isError ? 'alert.png' : 'common-icon_16X16_status_tip_ok.png';
        statusCont.update(
            '<span style="display:inline-flex; align-items:center; gap:5px; vertical-align:top;">' +
                '<img src="resources/images/icons/common_16x16/' + icon + '" style="width:16px; height:16px; flex-shrink:0;">' +
                '<span>' + message + '</span>' +
            '</span>',
        );
        if (statusCont.el) {
            statusCont.el.setStyle('color', color);
            statusCont.el.setOpacity(1);
        }

        if (!persist) {
            var page = this;
            this._statusFadeTimer = setTimeout(function () {
                page._statusFadeTimer = null;
                if (statusCont.el) {
                    statusCont.el.fadeOut({ duration: 1000 });
                }
            }, 4000);
        }
    },

    loadConfig: function () {
        var page = this;
        var actionMsg = 'Loading configuration...';
        page.maskWindow(actionMsg);

        AS.ARC.ajax({
            url: AS.ARC.util.getApiUrlWithSid(page.configApiUrl, { act: 'get' }),
            method: 'GET',
            enableFailureReturn: true,
            success: function (json) {
                var btnApply = page.win && page.win.down('#btnApply');
                if (btnApply && btnApply.setDisabled) {
                    btnApply.setDisabled(false);
                }
                page.setMfConfig(json); // Update UI with loaded config
                page.updateActionsUI();
                page.validate();
                page.unmaskWindow(actionMsg);
            },
            failure: function (json) {
                var btnApply = page.win && page.win.down('#btnApply');
                if (btnApply && btnApply.setDisabled) {
                    btnApply.setDisabled(true);
                }
                page.updateStatus('Error: ' + ((json && json.error) || 'Failed to load configuration'), true, true);
                page.unmaskWindow(actionMsg);
            },
        });
    },

    saveConfig: function () {
        var page = this;
        var actionMsg = 'Saving configuration...';
        page.maskWindow(actionMsg);

        AS.ARC.ajax({
            url: AS.ARC.util.getApiUrlWithSid(page.configApiUrl, { act: 'set' }),
            method: 'POST',
            enableFailureReturn: true,
            params: Ext.encode(page.getMfConfig()),
            success: function (json) {
                page.updateStatus('Settings applied successfully', false);
                page.unmaskWindow(actionMsg);
            },
            failure: function (json) {
                page.updateStatus('Error: ' + ((json && json.error) || 'Unable to save settings'), true);
                page.unmaskWindow(actionMsg);
            },
        });
    },

    applyValidatedApps: function (apps) {
        if (!apps || !apps.length) return;
        var grid = this.win && this.win.down('#appGrid');
        if (!grid || !grid.getStore) return;
        var store = grid.getStore();
        apps.forEach(function (app) {
            var updateData = Ext.apply({}, app);
            if (typeof app.configured === 'boolean') {
                updateData.selected = app.configured;
            }
            var record = store.findRecord('name', app.name, 0, false, false, true);
            if (record) {
                record.set(updateData);
                if (record.commit) {
                    record.commit();
                }
            } else {
                store.add(updateData);
            }
        });
    },

    validate: function (appName, silent, options) {
        var page = this;
        var opts = options || {};
        var forceRefresh = !!opts.forceRefresh;
        var target = page.getSelectedVolume();

        // Targeted single-app validation (fast ~50-100ms, or <20ms with mode='fast')
        if (appName) {
            var singleParams = {
                act: 'get',
                target: target,
                app: appName,
            };
            if (opts.mode) {
                singleParams.mode = opts.mode;
            }
            if (!silent) {
                page.updateStatus('Validating ' + appName + '...', false, true);
            }

            page._validatingCount = (page._validatingCount || 0) + 1;
            page.updateActionsUI();

            AS.ARC.ajax({
                url: AS.ARC.util.getApiUrlWithSid(page.validateApiUrl, singleParams),
                method: 'GET',
                enableFailureReturn: true,
                success: function (json) {
                    page._validatingCount = Math.max(0, (page._validatingCount || 1) - 1);
                    if (json && json.success && json.apps) {
                        page.applyValidatedApps(json.apps);
                    }
                    page.updateActionsUI();
                    if (!silent) {
                        page.updateStatus('', false);
                    }
                },
                failure: function () {
                    page._validatingCount = Math.max(0, (page._validatingCount || 1) - 1);
                    page.updateActionsUI();
                    page.updateStatus('Error: Failed to load validation data', true);
                },
            });
            return;
        }

        // Full sweep: Tier 1 (mode=fast, zero du) unlocks actions immediately; Tier 2 (mode=sizes, cached/batched) fills sizes in background
        var seq = (page._validateSeq = (page._validateSeq || 0) + 1);
        if (!silent) {
            page.updateStatus('Validating...', false, true);
        }

        page._validatingCount = (page._validatingCount || 0) + 1;
        page.updateActionsUI();

        AS.ARC.ajax({
            url: AS.ARC.util.getApiUrlWithSid(page.validateApiUrl, {
                act: 'get',
                target: target,
                mode: 'fast',
            }),
            method: 'GET',
            enableFailureReturn: true,
            success: function (json) {
                page._validatingCount = Math.max(0, (page._validatingCount || 1) - 1);
                if (seq !== page._validateSeq) {
                    page.updateActionsUI();
                    return;
                }
                if (json && json.success && json.apps) {
                    page.applyValidatedApps(json.apps);
                }
                page.updateActionsUI();

                var sizeParams = {
                    act: 'get',
                    target: target,
                    mode: 'sizes',
                };
                if (forceRefresh) {
                    sizeParams.refresh = '1';
                }
                if (!silent) {
                    page.updateStatus(forceRefresh ? 'Refreshing sizes...' : 'Loading sizes...', false, true);
                }

                AS.ARC.ajax({
                    url: AS.ARC.util.getApiUrlWithSid(page.validateApiUrl, sizeParams),
                    method: 'GET',
                    enableFailureReturn: true,
                    success: function (sizeJson) {
                        if (seq !== page._validateSeq) {
                            return;
                        }
                        if (sizeJson && sizeJson.success && sizeJson.apps) {
                            page.applyValidatedApps(sizeJson.apps);
                        }
                        if (!silent) {
                            page.updateStatus('', false);
                        }
                    },
                    failure: function () {
                        if (seq === page._validateSeq && !silent) {
                            page.updateStatus('', false);
                        }
                    },
                });
            },
            failure: function () {
                page._validatingCount = Math.max(0, (page._validatingCount || 1) - 1);
                page.updateActionsUI();
                page.updateStatus('Error: Failed to load validation data', true);
            },
        });
    },

    setMfConfig: function (newConfig) {
        var page = this;
        page.cgiConfig = newConfig; // Store config
        var selectedApps = newConfig.config?.selectedApps?.map(({ name }) => name) || [];
        var mappedApps = (newConfig.apps || []).map(({ package, enabled, mounted }) => ({
            name: package,
            selected: selectedApps.includes(package),
            enabled,
            status: 'unknown',
        }));
        var grid = page.win.down('#appGrid');
        if (grid) {
            grid.getStore().loadData(mappedApps);
        }
        if (newConfig.volumes) {
            var combo = page.win.down('combo[name=targetVolume]');
            if (combo) {
                combo.getStore().loadData(newConfig.volumes);
                if (combo.suspendEvents) {
                    combo.suspendEvents();
                }
                combo.setValue(newConfig.config.targetVolume);
                if (combo.resumeEvents) {
                    combo.resumeEvents();
                }
            }
        }
        if (newConfig.version) {
            var verField = page.win.down('#displayVersion');
            if (verField && verField.update) {
                verField.update('v' + Ext.String.htmlEncode(newConfig.version));
            }
        }
    },

    getMfConfig: function () {
        var page = this;
        var panel = page.win.down('#mainPanel');
        // Retrieving data from the form
        var values = panel.getValues();
        // 2. Grid (applications)
        var grid = page.win.down('#appGrid');
        values.selectedApps = grid
            .getStore()
            .data.items.map(r => r.data.selected && { name: r.get('name') })
            .filter(Boolean);
        return values;
    },

    promptTargetExists: function (app, target) {
        var page = this;
        if (Ext.ClassManager && Ext.ClassManager.isCreated('AS.ARC.msgWindow')) {
            var confirmDlg = Ext.create('AS.ARC.msgWindow', {
                parentWin: page.win,
                title: 'Target Directory Exists',
                width: 620,
                height: 280,
                iconType: 'warning',
                asItems: [
                    {
                        xtype: 'displayfield',
                        value:
                            '<div style="font-size: 13px; font-weight: bold; margin-bottom: 8px;">' +
                            'Target folder already contains data' +
                            '</div>' +
                            '<div style="font-size: 12px; line-height: 18px;">' +
                            'Target directory for <b>' +
                            Ext.String.htmlEncode(app) +
                            '</b> on volume <b>' +
                            Ext.String.htmlEncode(target) +
                            '</b> already contains data.<br><br>' +
                            'Are you sure you want to continue? Mirror mode (<code>--delete</code>) will overwrite files and remove any extra files on the target volume so it becomes an exact copy of the source.' +
                            '</div>',
                    },
                ],
                fbar: [
                    {
                        text: 'Continue',
                        handler: function () {
                            confirmDlg.close();
                            page.migrateSelectedApp(true);
                        },
                    },
                    {
                        text: 'Cancel',
                        handler: function () {
                            confirmDlg.close();
                        },
                    },
                ],
            });
            confirmDlg.show();
        } else {
            Ext.Msg.confirm(
                'Target Directory Exists',
                'Target directory for ' +
                    Ext.String.htmlEncode(app) +
                    ' on volume ' +
                    Ext.String.htmlEncode(target) +
                    ' already contains data.<br><br>Are you sure you want to continue? Mirror mode (--delete) will overwrite files and remove extra files on the target volume so it becomes an exact copy of the source.',
                function (btn) {
                    if (btn === 'yes') {
                        page.migrateSelectedApp(true);
                    }
                },
            );
        }
    },

    confirmEntwareAction: function (actionLabel, onConfirm) {
        var page = this;
        var bodyHtml =
            '<div style="font-size: 13px; font-weight: bold; margin-bottom: 8px;">' +
            'Entware is a MountFix runtime dependency' +
            '</div>' +
            '<div style="font-size: 12px; line-height: 18px;">' +
            '<b>entware</b> provides tools (<code>jq</code>, <code>rsync</code>, <code>bash</code>) used by MountFix and starts after <code>S02MountFix</code>.<br><br>' +
            'Are you sure you want to ' +
            Ext.String.htmlEncode(actionLabel) +
            ' <b>entware</b>?' +
            '</div>';

        if (Ext.ClassManager && Ext.ClassManager.isCreated('AS.ARC.msgWindow')) {
            var dlg = Ext.create('AS.ARC.msgWindow', {
                parentWin: page.win,
                title: 'Warning: Relocating Entware',
                width: 620,
                height: 270,
                iconType: 'warning',
                asItems: [{ xtype: 'displayfield', value: bodyHtml }],
                fbar: [
                    {
                        text: 'Continue',
                        handler: function () {
                            dlg.close();
                            onConfirm();
                        },
                    },
                    {
                        text: 'Cancel',
                        handler: function () {
                            dlg.close();
                        },
                    },
                ],
            });
            dlg.show();
        } else {
            Ext.Msg.confirm(
                'Warning: Relocating Entware',
                'entware provides tools (jq, rsync, bash) used by MountFix. Are you sure you want to ' +
                    Ext.String.htmlEncode(actionLabel) +
                    ' entware?',
                function (btn) {
                    if (btn === 'yes') {
                        onConfirm();
                    }
                },
            );
        }
    },

    migrateSelectedApp: function (force, skipEntwareWarn) {
        var page = this;
        var actionMsg = 'Copying application...';
        var target = page.getSelectedVolume();
        var app = page.selectedApp && (page.selectedApp.get ? page.selectedApp.get('name') : page.selectedApp.data.name);

        if (!target || !app) {
            page.updateStatus('Error: Select volume and application first', true);
            return;
        }

        if (app === 'entware' && !force && !skipEntwareWarn) {
            page.confirmEntwareAction('copy to target', function () {
                page.migrateSelectedApp(false, true);
            });
            return;
        }

        var existsInTarget = !!(page.selectedApp && (page.selectedApp.get ? page.selectedApp.get('existsInTarget') : page.selectedApp.data.existsInTarget));
        if (!force && existsInTarget) {
            page.promptTargetExists(app, target);
            return;
        }

        var params = { act: 'migrate', target: target, app: app };
        if (force) {
            params.force = '1';
        }

        page.maskWindow(actionMsg);
        AS.ARC.ajax({
            url: AS.ARC.util.getApiUrlWithSid(page.migrateApiUrl, params),
            method: 'POST',
            enableFailureReturn: true,
            success: function (json) {
                var res = (json && json.result) || {};
                if (res.target_exists && !force) {
                    page.unmaskWindow(actionMsg);
                    page.promptTargetExists(app, target);
                    return;
                }
                if (json && json.success && (res.success || res.success === undefined)) {
                    page.unmaskWindow(actionMsg);
                    page.updateStatus('Copying ' + app + ': 0%', false, true);
                    page.monitorMigrationStatus('Copying ' + app);
                } else {
                    page.unmaskWindow(actionMsg);
                    page.updateStatus('Error: ' + (res.error || (json && json.error) || 'Failed to start copying'), true);
                }
            },
            failure: function (json) {
                var res = (json && json.result) || {};
                if (res.target_exists && !force) {
                    page.unmaskWindow(actionMsg);
                    page.promptTargetExists(app, target);
                    return;
                }
                page.unmaskWindow(actionMsg);
                page.updateStatus('Error: ' + (res.error || (json && json.error) || 'Unable to start copying'), true);
            },
        });
    },

    syncBackSelectedApp: function (callbackOnComplete, skipConfirm, overrideTarget, overrideApp) {
        var page = this;
        var target = overrideTarget || page.getSelectedVolume();
        var app = overrideApp || (page.selectedApp && (page.selectedApp.get ? page.selectedApp.get('name') : page.selectedApp.data.name));

        if (!target || !app) {
            page.updateStatus('Error: Select volume and application first', true);
            return;
        }

        var startSyncBack = function () {
            var actionMsg = 'Syncing back ' + app + '...';
            page.maskWindow(actionMsg);

            AS.ARC.ajax({
                url: AS.ARC.util.getApiUrlWithSid(page.migrateApiUrl, { act: 'sync_back', target: target, app: app }),
                method: 'POST',
                enableFailureReturn: true,
                success: function (json) {
                    var res = (json && json.result) || {};
                    if (json && json.success && (res.success || res.success === undefined)) {
                        page.unmaskWindow(actionMsg);
                        page.updateStatus('Sync-back ' + app + ': 0%', false, true);
                        page.monitorMigrationStatus('Sync-back ' + app, callbackOnComplete);
                    } else {
                        page.unmaskWindow(actionMsg);
                        page.updateStatus('Error: ' + (res.error || (json && json.error) || 'Failed to start sync back'), true);
                    }
                },
                failure: function (json) {
                    page.unmaskWindow(actionMsg);
                    page.updateStatus('Error: ' + ((json && json.result && json.result.error) || (json && json.error) || 'Unable to start sync back'), true);
                },
            });
        };

        if (skipConfirm) {
            startSyncBack();
            return;
        }

        if (Ext.ClassManager && Ext.ClassManager.isCreated('AS.ARC.msgWindow')) {
            var confirmDlg = Ext.create('AS.ARC.msgWindow', {
                parentWin: page.win,
                title: 'Sync back: ' + app,
                width: 620,
                height: 280,
                iconType: 'warning',
                asItems: [
                    {
                        xtype: 'displayfield',
                        value:
                            '<div style="font-size: 13px; font-weight: bold; margin-bottom: 8px;">' +
                            'Mirror SSD data back to source volume?' +
                            '</div>' +
                            '<div style="font-size: 12px; line-height: 18px;">' +
                            'Sync-back for <b>' +
                            Ext.String.htmlEncode(app) +
                            '</b> from <b>' +
                            Ext.String.htmlEncode(target) +
                            '</b> runs in mirror mode (<code>--delete</code>).<br><br>' +
                            'The source copy on HDD will be made identical to SSD (files deleted on SSD will also be removed from HDD).' +
                            '</div>',
                    },
                ],
                fbar: [
                    {
                        text: 'Sync back',
                        handler: function () {
                            confirmDlg.close();
                            startSyncBack();
                        },
                    },
                    {
                        text: 'Cancel',
                        handler: function () {
                            confirmDlg.close();
                        },
                    },
                ],
            });
            confirmDlg.show();
        } else {
            Ext.Msg.confirm(
                'Sync back: ' + app,
                'Sync-back for ' +
                    Ext.String.htmlEncode(app) +
                    ' from ' +
                    Ext.String.htmlEncode(target) +
                    ' runs in mirror mode (--delete).<br><br>The HDD copy will be made identical to SSD (files deleted on SSD will also be removed from HDD). Continue?',
                function (btn) {
                    if (btn === 'yes') {
                        startSyncBack();
                    }
                },
            );
        }
    },

    mountSelectedApp: function (skipEntwareWarn) {
        var page = this;
        var app = page.selectedApp && (page.selectedApp.get ? page.selectedApp.get('name') : page.selectedApp.data.name);
        if (app === 'entware' && !skipEntwareWarn) {
            page.confirmEntwareAction('mount', function () {
                page.mountSelectedApp(true);
            });
            return;
        }
        var label = app ? (' ' + app) : '';
        page.bindMountAction('mount', 'Mounting' + label + '...', 'Mounted' + label + ' successfully');
    },

    unmountSelectedApp: function () {
        var page = this;
        var app = page.selectedApp && (page.selectedApp.get ? page.selectedApp.get('name') : page.selectedApp.data.name);
        if (!app) {
            page.updateStatus('Error: Select an application to unmount', true);
            return;
        }

        var running = !!(page.selectedApp && (page.selectedApp.get ? page.selectedApp.get('enabled') : page.selectedApp.data.enabled));
        if (running) {
            page.updateStatus('Application ' + app + ' is currently running. Stop it in AppCentral before unmounting.', true);
            return;
        }

        var onUnmountWithSyncBack = function () {
            // Unmount first, and only on successful unmount trigger sync-back (skip second confirm)
            page.bindMountAction('unmount', 'Unmounting ' + app + '...', 'Unmounted ' + app + ' successfully', function () {
                page.syncBackSelectedApp(null, true);
            });
        };

        var onUnmountOnly = function () {
            page.bindMountAction('unmount', 'Unmounting ' + app + '...', 'Unmounted ' + app + ' successfully');
        };

        if (Ext.ClassManager && Ext.ClassManager.isCreated('AS.ARC.msgWindow')) {
            var dlg = Ext.create('AS.ARC.msgWindow', {
                parentWin: page.win,
                title: 'Unmount: ' + app,
                width: 620,
                height: 290,
                iconType: 'question',
                asItems: [
                    {
                        xtype: 'displayfield',
                        value: '<div style="font-size: 13px; font-weight: bold; margin-bottom: 8px;">' +
                            'Unmount and Sync-back to source volume?' +
                            '</div>' +
                            '<div style="font-size: 12px; line-height: 18px;">' +
                            'Application <b>' + Ext.String.htmlEncode(app) + '</b> will be unmounted from the target volume.<br><br>' +
                            '<b>Recommendation:</b> Unmount first, then perform Sync-back to mirror latest data from SSD back to HDD (<code>--delete</code>: HDD copy will become identical to SSD).' +
                            '</div>'
                    }
                ],
                fbar: [
                    {
                        text: 'Unmount & Sync-back',
                        handler: function () {
                            dlg.close();
                            onUnmountWithSyncBack();
                        }
                    },
                    {
                        text: 'Unmount only',
                        handler: function () {
                            dlg.close();
                            onUnmountOnly();
                        }
                    },
                    {
                        text: 'Cancel',
                        handler: function () {
                            dlg.close();
                        }
                    }
                ]
            });
            dlg.show();
        } else {
            Ext.Msg.show({
                title: 'Unmount: ' + app,
                msg: 'Application <b>' + Ext.String.htmlEncode(app) + '</b> will be unmounted from the target volume.<br><br>Do you want to perform Sync-back after unmounting? (Mirror mode --delete: HDD copy will become identical to SSD.)',
                buttons: Ext.Msg.YESNOCANCEL,
                buttonText: {
                    yes: 'Unmount & Sync-back',
                    no: 'Unmount only',
                    cancel: 'Cancel',
                },
                fn: function (btn) {
                    if (btn === 'yes') {
                        onUnmountWithSyncBack();
                    } else if (btn === 'no') {
                        onUnmountOnly();
                    }
                }
            });
        }
    },

    bindMountAction: function (act, actionMsg, okMsg, onSuccessCallback) {
        var page = this;
        var target = page.getSelectedVolume();
        var app = page.selectedApp && (page.selectedApp.get ? page.selectedApp.get('name') : page.selectedApp.data.name);

        if (!target || !app) {
            page.updateStatus('Error: Select volume and application first', true);
            return;
        }

        page.maskWindow(actionMsg);
        AS.ARC.ajax({
            url: AS.ARC.util.getApiUrlWithSid(page.mountApiUrl, { act: act, target: target, app: app }),
            method: 'POST',
            enableFailureReturn: true,
            success: function (json) {
                page.unmaskWindow(actionMsg);
                if (json && json.success) {
                    // Optimistic UI update (IDEAS.md §1 D.2) before silent background reconciliation
                    var record = page.selectedApp;
                    if (record && record.set) {
                        var isMount = act === 'mount';
                        var optimistic = {
                            mounted: isMount
                                ? {
                                      source: json.bindSource || (target + '/AppCentral/' + app),
                                      target: json.bindTarget || ('/volume1/.@plugins/AppCentral/' + app),
                                  }
                                : null,
                            mismatch: null,
                        };
                        if (json.configUpdated !== false) {
                            optimistic.configured = isMount;
                            optimistic.selected = isMount;
                        }
                        record.set(optimistic);
                        if (record.commit) {
                            record.commit();
                        }
                    }
                    page.updateStatus(json.message || okMsg, false);
                    page.updateActionsUI();
                    if (typeof onSuccessCallback === 'function') {
                        onSuccessCallback();
                    } else {
                        page.validate(app, true, { mode: 'fast' });
                    }
                } else {
                    page.updateStatus('Error: ' + ((json && json.error) || 'Operation failed'), true);
                }
            },
            failure: function (json) {
                page.unmaskWindow(actionMsg);
                page.updateStatus('Error: ' + ((json && json.error) || ('Unable to ' + act + ' application')), true);
            },
        });
    },

    stopMigrationMonitor: function () {
        this._pollActive = false;
        if (this._pollTimer) {
            clearTimeout(this._pollTimer);
            this._pollTimer = null;
        }
    },

    formatTransferProgress: function (label, progress, lastLine) {
        var msg = label + ': ' + progress + '%';
        if (lastLine) {
            var m = String(lastLine).match(/\b(\d+(?:\.\d+)?[kMGT]?B\/s)\b/i);
            if (m && m[1]) {
                msg += ' (' + m[1] + ')';
            }
        }
        return msg;
    },

    updateMaskMessage: function (message) {
        if (!this.win || this.win.isDestroyed || !this.win.el) return;
        var msgEl = this.win.el.down && (this.win.el.down('.x-mask-msg-text') || this.win.el.down('.x-mask-msg div'));
        if (msgEl && msgEl.update) {
            msgEl.update(Ext.String.htmlEncode(message));
            return;
        }
        this.win.el.mask(message);
    },

    monitorMigrationStatus: function (actionLabel, callbackOnComplete) {
        var page = this;
        if (typeof actionLabel === 'function') {
            callbackOnComplete = actionLabel;
            actionLabel = null;
        }

        page.stopMigrationMonitor();

        var app = page.selectedApp && (page.selectedApp.get ? page.selectedApp.get('name') : page.selectedApp.data.name);
        var baseLabel = actionLabel || (app ? ('Operation ' + app) : 'Transfer');
        var initialMask = baseLabel + ': 0%';
        page.maskWindow(initialMask);
        page.updateStatus(initialMask, false, true);
        page._pollActive = true;

        var poll = function () {
            if (!page._pollActive) {
                return;
            }
            page._pollTimer = null;
            AS.ARC.ajax({
                url: AS.ARC.util.getApiUrlWithSid(page.migrateApiUrl, { act: 'status' }),
                method: 'GET',
                enableFailureReturn: true,
                success: function (json) {
                    if (!page._pollActive) {
                        return;
                    }
                    var result = (json && json.result) || {};
                    var appName = result.app;
                    var state = result.state;
                    var progress = parseInt(result.progress, 10) || 0;
                    var lastLine = result.lastLine || '';
                    var currentAppName = page.selectedApp && (page.selectedApp.get ? page.selectedApp.get('name') : page.selectedApp.data.name);

                    // Check for explicit failure state or ERROR marker in status file
                    if (state === 'error' || lastLine.indexOf('ERROR') !== -1) {
                        page.stopMigrationMonitor();
                        page.unmaskAll();
                        page.updateStatus('Error: ' + (lastLine || 'Transfer failed'), true);
                        return;
                    }

                    if (json && json.success) {
                        var statusMsg = page.formatTransferProgress(
                            actionLabel || (appName ? ('Transfer ' + appName) : 'Transfer'),
                            progress,
                            lastLine,
                        );
                        page.updateMaskMessage(statusMsg);
                        page.updateStatus(statusMsg, false, true);

                        var finished = state === 'done' && (!currentAppName || appName === currentAppName);
                        if (finished) {
                            page.stopMigrationMonitor();
                            page.unmaskAll();
                            page.updateStatus((actionLabel || 'Operation') + ' completed successfully', false);
                            page.validate(appName || app, true);
                            if (typeof callbackOnComplete === 'function') {
                                callbackOnComplete();
                            }
                            return;
                        }
                        page._pollTimer = setTimeout(poll, 500);
                    } else {
                        page.stopMigrationMonitor();
                        page.unmaskAll();
                        page.updateStatus('Error: ' + ((json && (json.message || json.error)) || 'Transfer failed'), true);
                    }
                },
                failure: function () {
                    if (!page._pollActive) {
                        return;
                    }
                    page.stopMigrationMonitor();
                    page.unmaskAll();
                    page.updateStatus('Error: Unable to check transfer status', true);
                },
            });
        };

        page._pollTimer = setTimeout(poll, 200);
    },

    buildDeleteTargetSummaryHtml: function (target, app, preview, chkId) {
        var enc = Ext.String.htmlEncode;
        var p = preview || {};
        var counts = p.counts || {};
        var extra = counts.extraOnSsd || 0;
        var modified = counts.modifiedOnSsd || 0;
        var hddOnly = counts.onlyOnHdd || 0;
        var total = p.totalChanges || (extra + modified + hddOnly);
        var samples = p.samples || [];
        var targetPath = p.targetPath || (target + '/AppCentral/' + app);
        var targetSize = p.targetSize && p.targetSize !== '0' ? p.targetSize : '0';
        var hasDiff = !!(p.hasDifferences || p.hasHddOnly);

        var html =
            '<div style="font-size: 12px; line-height: 18px;">' +
            '<div style="font-size: 13px; font-weight: bold; margin-bottom: 6px;">' +
            'Delete SSD copy of ' + enc(app) + '?' +
            '</div>' +
            '<div style="margin-bottom: 10px;">' +
            'Target path: <code>' + enc(targetPath) + '</code> &nbsp;|&nbsp; Reclaimable space: <b>' + enc(targetSize) + '</b>' +
            '</div>';

        if (hasDiff) {
            html +=
                '<div style="background:#fef3c7; border:1px solid #f59e0b; border-radius:4px; padding:8px 10px; margin-bottom:10px; color:#78350f;">' +
                '<b>Differences detected between SSD target and /volume1 copy:</b><br>' +
                '&bull; Extra on SSD (not on /volume1): <b>' + extra + '</b><br>' +
                '&bull; Modified on SSD vs /volume1: <b>' + modified + '</b><br>' +
                '&bull; Only on /volume1 (removed on SSD): <b>' + hddOnly + '</b>';

            if (samples.length > 0) {
                var lines = samples.map(function (item) {
                    var prefix = item.change === 'extra_on_ssd' ? '+ ' : item.change === 'only_on_hdd' ? '- ' : '~ ';
                    return prefix + enc(item.path || '');
                });
                if (total > samples.length) {
                    lines.push('... and ' + (total - samples.length) + ' more');
                }
                html +=
                    '<div style="margin-top:6px; max-height:110px; overflow:auto; background:#fffbeb; border:1px solid #fde68a; padding:6px 8px; font-family:monospace; font-size:11px; white-space:pre;">' +
                    lines.join('\n') +
                    '</div>';
            }
            html += '</div>';
        } else {
            html +=
                '<div style="background:#dcfce7; border:1px solid #16a34a; border-radius:4px; padding:8px 10px; margin-bottom:10px; color:#14532d;">' +
                '<b>In sync with /volume1:</b> No newer or extra files were detected on the target SSD.' +
                '</div>';
        }

        html +=
            '<div style="color:#991b1b; margin-top:4px;">' +
            '<b>Warning:</b> Deletion is permanent and cannot be undone.' +
            '</div>';

        if (chkId) {
            // ADM adm3.css hides raw input[type="checkbox"] (display:none) and draws its themed 16x16 sprite on `input[type="checkbox"] + label span`
            html +=
                '<div style="margin-top:12px; padding:8px 10px; background:#f9fafb; border:1px solid #d1d5db; border-radius:4px;">' +
                '<input type="checkbox" id="' + enc(chkId) + '">' +
                '<label for="' + enc(chkId) + '" style="display:flex; align-items:center; gap:8px; cursor:pointer; user-select:none; color:#111827; line-height:18px;">' +
                '<span style="flex-shrink:0;"></span>' +
                '<div>I understand that deleting <b>' + enc(targetPath) + '</b> is permanent and cannot be undone.</div>' +
                '</label>' +
                '</div>';
        }

        html += '</div>';
        return html;
    },

    // AS.ARC.modalWindow's constructor re-applies resizable:false after our config, so set it before first render.
    createSubWindow: function (cfg) {
        var win = Ext.create('AS.ARC.subWindow', cfg);
        win.resizable = true;
        return win;
    },

    showDeleteTargetDialog: function (target, app, preview) {
        var page = this;
        var hasDiff = !!(preview && (preview.hasDifferences || preview.hasHddOnly));
        var targetPath = (preview && preview.targetPath) || (target + '/AppCentral/' + app);
        var chkId = (Ext.id && Ext.id(null, 'mf-del-chk-')) || ('mf-del-chk-' + Date.now());
        var summaryHtml = page.buildDeleteTargetSummaryHtml(target, app, preview, chkId);

        if (Ext.ClassManager && Ext.ClassManager.isCreated('AS.ARC.subWindow')) {
            var dlg = null;
            var setDeleteButtonsEnabled = function (enabled) {
                if (!dlg) return;
                var bSync = dlg.down('#btnConfirmSyncAndDelete');
                var bDel = dlg.down('#btnConfirmDeleteTarget');
                if (bSync) bSync.setDisabled(!enabled);
                if (bDel) bDel.setDisabled(!enabled);
            };

            var fbar = [];
            if (hasDiff) {
                fbar.push({
                    text: 'Sync back & Delete target',
                    itemId: 'btnConfirmSyncAndDelete',
                    disabled: true,
                    handler: function () {
                        dlg.close();
                        page.syncBackSelectedApp(
                            function () {
                                page.executeDeleteTarget(target, app, app);
                            },
                            true,
                            target,
                            app,
                        );
                    },
                });
                fbar.push({
                    text: 'Delete target only',
                    itemId: 'btnConfirmDeleteTarget',
                    disabled: true,
                    handler: function () {
                        dlg.close();
                        page.executeDeleteTarget(target, app, app);
                    },
                });
            } else {
                fbar.push({
                    text: 'Delete target',
                    itemId: 'btnConfirmDeleteTarget',
                    disabled: true,
                    handler: function () {
                        dlg.close();
                        page.executeDeleteTarget(target, app, app);
                    },
                });
            }
            fbar.push({
                text: 'Cancel',
                handler: function () {
                    dlg.close();
                },
            });

            dlg = page.createSubWindow({
                parentWin: page.win,
                title: 'Delete Target Copy: ' + app,
                width: 640,
                height: hasDiff ? 470 : 340,
                minWidth: 520,
                minHeight: 320,
                modal: true,
                items: [
                    {
                        xtype: 'asPanelTop10',
                        border: false,
                        html: summaryHtml,
                        listeners: {
                            afterrender: function (panel) {
                                var dom = panel.getEl && panel.getEl().dom;
                                var cb = (dom && dom.querySelector('#' + chkId)) || (typeof document !== 'undefined' && document.getElementById(chkId));
                                if (cb) {
                                    cb.addEventListener('change', function () {
                                        setDeleteButtonsEnabled(!!cb.checked);
                                    });
                                }
                            },
                        },
                    },
                ],
                fbar: fbar,
            });
            dlg.show();
        } else {
            Ext.Msg.confirm(
                'Delete Target Copy: ' + app,
                'Permanently delete ' + Ext.String.htmlEncode(targetPath) + '? This action cannot be undone.',
                function (btn) {
                    if (btn === 'yes') {
                        page.executeDeleteTarget(target, app, app);
                    }
                },
            );
        }
    },

    deleteSelectedAppTarget: function () {
        var page = this;
        var target = page.getSelectedVolume();
        var app = page.selectedApp && (page.selectedApp.get ? page.selectedApp.get('name') : page.selectedApp.data.name);

        if (!target || !app) {
            page.updateStatus('Error: Select volume and application first', true);
            return;
        }

        var actionMsg = 'Checking target copy for ' + app + '...';
        page.maskWindow(actionMsg);

        AS.ARC.ajax({
            url: AS.ARC.util.getApiUrlWithSid(page.migrateApiUrl, { act: 'delete_preview', target: target, app: app }),
            method: 'GET',
            enableFailureReturn: true,
            success: function (json) {
                page.unmaskWindow(actionMsg);
                var res = (json && json.result) || {};
                if (json && json.success && res.success !== false) {
                    page.showDeleteTargetDialog(target, app, res);
                } else {
                    page.updateStatus('Error: ' + (res.error || (json && json.error) || 'Delete preview failed'), true);
                }
            },
            failure: function (json) {
                page.unmaskWindow(actionMsg);
                var res = (json && json.result) || {};
                page.updateStatus('Error: ' + (res.error || (json && json.error) || 'Unable to inspect target copy'), true);
            },
        });
    },

    executeDeleteTarget: function (target, app, confirmName) {
        var page = this;
        var actionMsg = 'Deleting target copy of ' + app + '...';
        page.maskWindow(actionMsg);

        AS.ARC.ajax({
            url: AS.ARC.util.getApiUrlWithSid(page.migrateApiUrl, {
                act: 'delete_target',
                target: target,
                app: app,
                confirm: confirmName,
            }),
            method: 'POST',
            enableFailureReturn: true,
            success: function (json) {
                page.unmaskWindow(actionMsg);
                var res = (json && json.result) || {};
                if (json && json.success && res.success !== false) {
                    if (res.volumes && res.volumes.length > 0) {
                        var combo = page.win.down('combo[name=targetVolume]');
                        if (combo && combo.getStore) {
                            var curVal = combo.getValue ? combo.getValue() : target;
                            if (combo.suspendEvents) combo.suspendEvents();
                            combo.getStore().loadData(res.volumes);
                            if (combo.setValue) combo.setValue(curVal);
                            if (combo.resumeEvents) combo.resumeEvents();
                        }
                    }
                    // Optimistic UI update (IDEAS.md §1 D.2)
                    var grid = page.win.down('#appGrid');
                    var store = grid && grid.getStore && grid.getStore();
                    var delRec = (store && store.findRecord && store.findRecord('name', app, 0, false, false, true)) || page.selectedApp;
                    if (delRec && delRec.set) {
                        delRec.set({ existsInTarget: false, targetSize: '0', targetSizeKb: 0 });
                        if (delRec.commit) delRec.commit();
                    }
                    page.updateActionsUI();
                    page.updateStatus(res.message || ('Deleted target copy of ' + app), false);
                    page.validate(app, true);
                } else {
                    page.updateStatus('Error: ' + (res.error || (json && json.error) || 'Failed to delete target copy'), true);
                }
            },
            failure: function (json) {
                page.unmaskWindow(actionMsg);
                var res = (json && json.result) || {};
                page.updateStatus('Error: ' + (res.error || (json && json.error) || 'Unable to delete target copy'), true);
            },
        });
    },

    showHelpDialog: function () {
        var page = this;
        var docUrl = page.helpDocUrl || 'https://github.com/pawel-mika/asustor-mountfix#readme';
        var b = function (t) {
            return '<span style="font-weight:700;">' + t + '</span>';
        };
        var bodyHtml =
            '<div style="font-size: 12px; line-height: 18px; padding-bottom: 8px;">' +
            b('Relocate an app (HDD &rarr; SSD):') + '<br>' +
            '1. Stop the app in AppCentral &rarr; 2. ' + b('Copy to target') + ' &rarr; 3. ' + b('Mount') + ' &rarr; 4. Start the app.<br><br>' +
            b('Move back to HDD (SSD &rarr; HDD):') + '<br>' +
            '1. Stop the app in AppCentral &rarr; 2. ' + b('Unmount &amp; Sync-back') + ' &rarr; 3. Start the app &rarr; 4. (Optional) once verified, stop the app and click ' + b('Delete target') + ' to reclaim SSD space.<br><br>' +
            b('Tweaks (CPU Frequency Governor &amp; Memory/Swap Sysctl):') + '<br>' +
            'Use the ' + b('Tweaks') + ' tab to tune CPU scaling and VM swappiness (changes apply immediately on ' + b('Apply') + ' and persist across reboots):<br>' +
            '&bull; ' + b('performance (ADM Default):') + ' Keeps CPU cores near maximum clock speed at all times for lowest latency, with higher idle power/thermals.<br>' +
            '&bull; ' + b('schedutil (Recommended):') + ' Scheduler-driven scaling — lowers idle clocks and ramps to full turbo in sub-milliseconds under load.<br>' +
            '&bull; ' + b('conservative:') + ' Gradually steps clocks up and down for lowest dynamic power/heat, with slightly slower burst ramp-up.<br>' +
            '&bull; ' + b('ADM Default (Off):') + ' Leaves kernel <code>vm.swappiness</code>, <code>vfs_cache_pressure</code>, and writeback timers untouched on boot (restores ADM defaults when switching back via Apply).<br>' +
            '&bull; ' + b('Low Swap (swappiness=1, vfs_cache_pressure=10):') + ' Keeps metadata cached longer and extends dirty writeback to 60s (UPS recommended).<br>' +
            '&bull; ' + b('Emergency Only / Anti-HDD-Wakeup (swappiness=0, vfs_cache_pressure=100 + Docker cgroups):') + ' Prevents anonymous pages and Docker cgroup v1 containers from touching HDD swap unless RAM and cache are truly exhausted; extends dirty writeback to 60s (UPS recommended).<br><br>' +
            b('HDD Monitor (also useful on HDD-only NAS):') + '<br>' +
            'Even without an SSD volume, you can use the ' + b('HDD Monitor') + ' tab (read-only, all state in RAM <code>/tmp</code>) to see which processes, AppCentral packages, or network clients wake your mechanical drives from standby. Double-click any ' + b('Timeline') + ' row for full event details, or use ' + b('Export') + ' (JSON/CSV).<br><br>' +
            b('Important safety rules:') + '<br>' +
            '&bull; Always stop an application before copying, mounting, unmounting, syncing back, or deleting target data.<br>' +
            '&bull; ' + b('Sync back') + ' and overwriting an existing target use mirror mode (<code>--delete</code>).<br>' +
            '&bull; ' + b('Delete target') + ' previews SSD vs. HDD differences first and requires explicit confirmation.<br>' +
            '&bull; Unmount all apps before uninstalling MountFix (uninstall is blocked while mounts are active).<br><br>' +
            '<a href="' + docUrl + '" target="_blank" rel="noopener noreferrer" style="color: #007dff; text-decoration: underline;">' +
            'Open full documentation on GitHub &rarr;</a>' +
            '</div>';

        if (Ext.ClassManager && Ext.ClassManager.isCreated('AS.ARC.subWindow')) {
            var subDlg = page.createSubWindow({
                parentWin: page.win,
                title: 'MountFix Quick Guide',
                width: 660,
                height: 540,
                minWidth: 520,
                minHeight: 320,
                modal: true,
                items: [
                    {
                        xtype: 'asPanelTop10',
                        border: false,
                        html: bodyHtml,
                    },
                ],
                fbar: [
                    {
                        text: 'Close',
                        handler: function () {
                            subDlg.close();
                        },
                    },
                ],
            });
            subDlg.show();
        } else if (Ext.ClassManager && Ext.ClassManager.isCreated('AS.ARC.msgWindow')) {
            var dlg = Ext.create('AS.ARC.msgWindow', {
                parentWin: page.win,
                title: 'MountFix Quick Guide',
                width: 660,
                height: 500,
                iconType: 'info',
                asItems: [{ xtype: 'displayfield', value: bodyHtml }],
                fbar: [
                    {
                        text: 'Close',
                        handler: function () {
                            dlg.close();
                        },
                    },
                ],
            });
            dlg.show();
        } else {
            Ext.Msg.alert('MountFix Quick Guide', bodyHtml);
        }
    },

    unmaskAll: function () {
        this.maskStack = [];
        if (this.win && !this.win.isDestroyed && this.win.el) {
            this.win.el.unmask();
        }
    },

    maskWindow: function (message) {
        if (!this.maskStack) {
            this.maskStack = [];
        }
        message = message || 'Working...';
        this.maskStack.push(message);
        if (this.win && !this.win.isDestroyed && this.win.el) {
            this.win.el.mask(this.maskStack[this.maskStack.length - 1]);
        }
    },

    unmaskWindow: function (message) {
        if (!this.maskStack) {
            this.maskStack = [];
        }
        if (message) {
            Ext.Array.remove(this.maskStack, message);
        } else {
            this.maskStack.pop();
        }

        if (this.maskStack.length > 0) {
            if (this.win && !this.win.isDestroyed && this.win.el) {
                this.win.el.mask(this.maskStack[this.maskStack.length - 1]);
            }
        } else {
            if (this.win && !this.win.isDestroyed && this.win.el) {
                this.win.el.unmask();
            }
        }
    },
});


/**
 * MountFix HDD Activity Monitor (ExtJS 4 Mixin)
 */
Ext.define('AS.ARC.apps.MountFix.Diskwatch', {
    diskwatchApiUrl: AS.ARC.util.getUserAppsPath() + 'MountFix/' + 'diskwatch.cgi',

    formatDwKb: function (kb) {
        var n = parseInt(kb, 10) || 0;
        if (n <= 0) return '<span style="color:#9ca3af;">—</span>';
        if (n < 1024) return n + 'K';
        if (n < 1048576) return (n / 1024).toFixed(1) + 'M';
        return (n / 1048576).toFixed(1) + 'G';
    },

    formatDwSeconds: function (sec, forceHours) {
        var s = Math.max(0, parseInt(sec, 10) || 0);
        if (forceHours || s >= 3600) {
            var h = Math.floor(s / 3600);
            var rem = s % 3600;
            var m = Math.floor(rem / 60);
            var r = rem % 60;
            return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m + ':' + (r < 10 ? '0' : '') + r;
        }
        var mins = Math.floor(s / 60);
        var secs = s % 60;
        return (mins < 10 ? '0' : '') + mins + ':' + (secs < 10 ? '0' : '') + secs;
    },

    escapeCsvField: function (val) {
        var s = val === null || val === undefined ? '' : String(val);
        if (/[",\r\n]/.test(s)) {
            return '"' + s.replace(/"/g, '""') + '"';
        }
        return s;
    },

    downloadDwFile: function (filename, content, mimeType) {
        try {
            var blob = new Blob([content], { type: mimeType || 'text/plain;charset=utf-8' });
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(function () {
                URL.revokeObjectURL(url);
            }, 1000);
        } catch (e) {
            if (this.updateStatus) {
                this.updateStatus('Export failed: ' + (e && e.message ? e.message : e), true);
            }
        }
    },

    exportDiskwatch: function (format) {
        var data = this._lastDwStatus;
        if (!data) return;

        var now = new Date();
        var pad = function (n) {
            return n < 10 ? '0' + n : String(n);
        };
        var stamp =
            now.getFullYear() +
            pad(now.getMonth() + 1) +
            pad(now.getDate()) +
            '-' +
            pad(now.getHours()) +
            pad(now.getMinutes()) +
            pad(now.getSeconds());

        if (format === 'json') {
            this.downloadDwFile(
                'mountfix-hdd-monitor-' + stamp + '.json',
                JSON.stringify(data, null, 2) + '\n',
                'application/json;charset=utf-8',
            );
            return;
        }

        var fn = this;
        var rows = [];
        if (format === 'csv_summary') {
            rows.push(['Process', 'AppCentral', 'Wakeups', 'Hits', 'ReadKB', 'WriteKB', 'DState', 'LastSeen', 'Relocation'].join(','));
            (data.culprits || []).forEach(function (c) {
                rows.push(
                    [
                        fn.escapeCsvField(c.process),
                        fn.escapeCsvField(c.appName),
                        c.wakeups || 0,
                        c.hits || 0,
                        c.readKB || 0,
                        c.writeKB || 0,
                        c.dState || 0,
                        fn.escapeCsvField(c.lastSeen),
                        fn.escapeCsvField(c.relocationStatus),
                    ].join(','),
                );
            });
            this.downloadDwFile('mountfix-hdd-summary-' + stamp + '.csv', rows.join('\n') + '\n', 'text/csv;charset=utf-8');
        } else if (format === 'csv_timeline') {
            rows.push(['Time', 'Wakeup', 'Devices', 'Processes', 'Clients'].join(','));
            (data.timeline || []).forEach(function (t) {
                rows.push(
                    [
                        fn.escapeCsvField(t.time),
                        t.wakeup ? 'true' : 'false',
                        fn.escapeCsvField(t.devices),
                        fn.escapeCsvField(t.processes),
                        fn.escapeCsvField(t.clients || ''),
                    ].join(','),
                );
            });
            this.downloadDwFile('mountfix-hdd-timeline-' + stamp + '.csv', rows.join('\n') + '\n', 'text/csv;charset=utf-8');
        }
    },

    formatDwDeltaLabel: function (r, w) {
        if (r === '0K' && w === '0K') return 'spin-up (0K)';
        if (r === '0K' && w !== '0K') return 'W ' + w;
        if (w === '0K' && r !== '0K') return 'R ' + r;
        return 'R ' + r + ' / W ' + w;
    },

    parseDwDeviceTokens: function (raw) {
        var fn = this;
        var str = raw ? String(raw) : '';
        var result = { arrays: [], baseDisks: [], partitions: [], matched: 0 };
        if (!str) return result;

        str.split(/\s+/).forEach(function (tok) {
            if (!tok) return;
            var m = /^([a-zA-Z0-9_-]+)\(\+(\d+[KMGT]?)\/\+(\d+[KMGT]?)\)$/.exec(tok);
            if (!m) return;
            result.matched++;
            var dev = m[1];
            var item = { dev: dev, delta: fn.formatDwDeltaLabel(m[2], m[3]), raw: tok };
            if (/^md\d+$/.test(dev)) {
                result.arrays.push(item);
            } else if (/^sd[a-z]+$/.test(dev)) {
                result.baseDisks.push(item);
            } else {
                result.partitions.push(item);
            }
        });
        return result;
    },

    formatDwDevicesHtml: function (raw, meta) {
        var str = raw ? String(raw) : '';
        if (!str) return '';

        var parsed = this.parseDwDeviceTokens(str);
        if (parsed.matched === 0) {
            return Ext.String.htmlEncode(str);
        }

        var arrays = parsed.arrays;
        var baseDisks = parsed.baseDisks;
        var partitions = parsed.partitions;

        if (meta) {
            var tipLines = [];
            if (arrays.length) {
                tipLines.push('<b>RAID Arrays:</b> ' + Ext.String.htmlEncode(arrays.map(function (x) { return x.dev + ' (' + x.delta + ')'; }).join(', ')));
            }
            if (baseDisks.length) {
                tipLines.push('<b>Physical Disks:</b> ' + Ext.String.htmlEncode(baseDisks.map(function (x) { return x.dev + ' (' + x.delta + ')'; }).join(', ')));
            }
            if (partitions.length) {
                tipLines.push('<b>Partitions:</b> ' + Ext.String.htmlEncode(partitions.map(function (x) { return x.dev + ' (' + x.delta + ')'; }).join(', ')));
            }
            meta.tdAttr = 'data-qtip="' + Ext.String.htmlEncode(tipLines.join('<br/>')) + '"';
        }

        var parts = [];
        arrays.forEach(function (a) {
            var isSys = a.dev === 'md0';
            var bg = isSys ? '#fef3c7' : '#eef2ff';
            var fg = isSys ? '#92400e' : '#1e40af';
            parts.push(
                '<span style="display:inline-block;padding:0 5px;margin-right:4px;border-radius:3px;background:' +
                    bg +
                    ';color:' +
                    fg +
                    ';font-weight:bold;font-size:11px;">' +
                    Ext.String.htmlEncode(a.dev + ' ' + a.delta) +
                    '</span>',
            );
        });

        var inlineDisks = baseDisks.length ? baseDisks : arrays.length ? [] : partitions;
        if (inlineDisks.length) {
            parts.push(
                '<span style="color:#4b5563;">' +
                    Ext.String.htmlEncode(
                        inlineDisks
                            .map(function (d) {
                                return d.dev + ' ' + d.delta;
                            })
                            .join(' \u00b7 '),
                    ) +
                    '</span>',
            );
        }

        return parts.join(' ');
    },

    showTimelineEventDetails: function (record) {
        if (!record) return;
        var fn = this;
        var enc = Ext.String.htmlEncode;
        var time = record.get('time') || '';
        var wakeup = !!record.get('wakeup');
        var devices = record.get('devices') || '';
        var processes = record.get('processes') || '';
        var clients = record.get('clients') || '';

        var labelStyle = 'font-size:12px;font-weight:700;color:#111827;margin-bottom:5px;';
        var subLabelStyle = 'font-size:11px;font-weight:700;color:#4b5563;min-width:105px;display:inline-block;';
        var boxStyle = 'background:#f9fafb;border:1px solid #e5e7eb;border-radius:4px;padding:8px 10px;margin-bottom:10px;';

        // 1. Format Active Processes into compact pills (matching table R/W labels)
        var procHtml = '';
        if (processes) {
            var procItems = String(processes)
                .split(/,\s*/)
                .filter(function (s) {
                    return !!s;
                });
            procHtml = procItems
                .map(function (pStr) {
                    var pm = /^(.+?)\s*\(\+(\d+[KMGT]?)\/\+(\d+[KMGT]?)\)$/.exec(pStr);
                    if (pm) {
                        var deltaTxt = fn.formatDwDeltaLabel(pm[2], pm[3]);
                        return (
                            '<span style="display:inline-block;background:#ffffff;border:1px solid #d1d5db;border-radius:4px;padding:2px 8px;margin:2px 6px 2px 0;">' +
                            '<span style="font-weight:700;color:#111827;">' +
                            enc(pm[1]) +
                            '</span> ' +
                            '<span style="color:#2563eb;font-weight:600;">' +
                            enc(deltaTxt) +
                            '</span></span>'
                        );
                    }
                    return (
                        '<span style="display:inline-block;background:#ffffff;border:1px solid #d1d5db;border-radius:4px;padding:2px 8px;margin:2px 6px 2px 0;color:#374151;font-weight:600;">' +
                        enc(pStr) +
                        '</span>'
                    );
                })
                .join('');
        } else {
            procHtml = '<span style="color:#6b7280;">None recorded</span>';
        }

        // 2. Format Network Context into subtle pills
        var clientHtml = '';
        if (clients) {
            clientHtml = String(clients)
                .split(/,\s*/)
                .filter(function (s) {
                    return !!s;
                })
                .map(function (cStr) {
                    var cm = /^([A-Za-z0-9_-]+)\(([^)]+)\)$/.exec(cStr);
                    if (cm) {
                        return (
                            '<span style="display:inline-block;background:#ffffff;border:1px solid #d1d5db;border-radius:4px;padding:2px 8px;margin:2px 6px 2px 0;">' +
                            '<span style="font-weight:700;color:#374151;">' +
                            enc(cm[1]) +
                            '</span> ' +
                            '<span style="color:#6b7280;">' +
                            enc(cm[2]) +
                            '</span></span>'
                        );
                    }
                    return (
                        '<span style="display:inline-block;background:#ffffff;border:1px solid #d1d5db;border-radius:4px;padding:2px 8px;margin:2px 6px 2px 0;color:#374151;">' +
                        enc(cStr) +
                        '</span>'
                    );
                })
                .join('');
        } else {
            clientHtml = '<span style="color:#6b7280;">None detected during this sample window</span>';
        }

        // 3. Format HDD Devices into grouped RAID Arrays / Physical Disks / Partitions + copyable raw footer
        var parsedDevs = fn.parseDwDeviceTokens(devices);
        var devGroupsHtml = '';
        if (parsedDevs.matched > 0) {
            if (parsedDevs.arrays.length) {
                var arrBadges = parsedDevs.arrays
                    .map(function (a) {
                        var isSys = a.dev === 'md0';
                        var bg = isSys ? '#fef3c7' : '#eef2ff';
                        var fg = isSys ? '#92400e' : '#1e40af';
                        var border = isSys ? '#f59e0b' : '#c7d2fe';
                        var role = isSys ? ' (ADM system)' : '';
                        return (
                            '<span style="display:inline-block;padding:2px 8px;margin:2px 6px 2px 0;border-radius:4px;background:' +
                            bg +
                            ';border:1px solid ' +
                            border +
                            ';color:' +
                            fg +
                            ';font-weight:700;">' +
                            enc(a.dev + role + ' \u00b7 ' + a.delta) +
                            '</span>'
                        );
                    })
                    .join('');
                devGroupsHtml += '<div style="margin-bottom:6px;"><span style="' + subLabelStyle + '">RAID Arrays:</span>' + arrBadges + '</div>';
            }
            if (parsedDevs.baseDisks.length) {
                var diskBadges = parsedDevs.baseDisks
                    .map(function (d) {
                        return (
                            '<span style="display:inline-block;padding:2px 8px;margin:2px 6px 2px 0;border-radius:4px;background:#ffffff;border:1px solid #d1d5db;color:#111827;">' +
                            '<span style="font-weight:700;">' +
                            enc(d.dev) +
                            '</span> ' +
                            '<span style="color:#4b5563;">' +
                            enc(d.delta) +
                            '</span></span>'
                        );
                    })
                    .join('');
                devGroupsHtml += '<div style="margin-bottom:6px;"><span style="' + subLabelStyle + '">Physical Disks:</span>' + diskBadges + '</div>';
            }
            if (parsedDevs.partitions.length) {
                var partBadges = parsedDevs.partitions
                    .map(function (pt) {
                        return (
                            '<span style="display:inline-block;padding:1px 6px;margin:2px 5px 2px 0;border-radius:3px;background:#f3f4f6;border:1px solid #e5e7eb;color:#4b5563;font-size:11px;">' +
                            '<span style="font-weight:600;color:#374151;">' +
                            enc(pt.dev) +
                            '</span> ' +
                            enc(pt.delta) +
                            '</span>'
                        );
                    })
                    .join('');
                devGroupsHtml += '<div style="margin-bottom:6px;"><span style="' + subLabelStyle + '">Partitions:</span>' + partBadges + '</div>';
            }
            devGroupsHtml +=
                '<div style="margin-top:6px;padding-top:6px;border-top:1px dashed #e5e7eb;font-size:11px;color:#6b7280;">' +
                '<span style="font-weight:700;color:#4b5563;">Raw diskstats:</span> ' +
                '<span style="font-family:monospace;">' +
                enc(devices) +
                '</span></div>';
        } else {
            devGroupsHtml = '<div style="font-family:monospace;font-size:11px;color:#374151;">' + enc(devices || '—') + '</div>';
        }

        var stateBadge = wakeup
            ? '<span style="background:#f97316;color:#ffffff;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:700;margin-left:8px;">WAKEUP (standby \u2192 active)</span>'
            : '<span style="background:#e5e7eb;color:#374151;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:600;margin-left:8px;">I/O on active HDD</span>';

        var html =
            '<div style="font-size:12px;line-height:1.6;color:#111827;user-select:text;overflow-wrap:break-word;word-break:break-word;">' +
            '<div style="display:flex;align-items:center;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid #e5e7eb;">' +
            '<span style="font-weight:700;color:#374151;margin-right:6px;">Event Time:</span>' +
            '<span style="font-size:14px;font-weight:700;color:#111827;">' +
            enc(time) +
            '</span>' +
            stateBadge +
            '</div>' +
            '<div style="' +
            labelStyle +
            '">Active Processes</div>' +
            '<div style="' +
            boxStyle +
            '">' +
            procHtml +
            '</div>' +
            '<div style="' +
            labelStyle +
            '">Active Network Context <span style="font-weight:400;font-size:11px;color:#6b7280;">(concurrent TCP connections at time of I/O)</span></div>' +
            '<div style="' +
            boxStyle +
            '">' +
            clientHtml +
            '</div>' +
            '<div style="' +
            labelStyle +
            '">HDD Activity Breakdown</div>' +
            '<div style="' +
            boxStyle +
            'margin-bottom:0;">' +
            devGroupsHtml +
            '</div>' +
            '</div>';

        var detailWin = this.createSubWindow({
            parentWin: this.win,
            title: 'Timeline Event Details (' + Ext.String.htmlEncode(time) + ')',
            width: 760,
            height: 600,
            minWidth: 480,
            minHeight: 320,
            modal: true,
            items: [
                {
                    xtype: 'asPanelTop10',
                    border: false,
                    html: html,
                },
            ],
            fbar: [
                {
                    text: 'Close',
                    handler: function () {
                        detailWin.close();
                    },
                },
            ],
        });
        detailWin.show();
    },

    createDiskwatchPanel: function () {
        var fn = this;

        var durationStore = Ext.create('Ext.data.Store', {
            fields: ['value', 'label'],
            data: [
                { value: 30, label: '30 sec (1s)' },
                { value: 60, label: '1 min (1s)' },
                { value: 300, label: '5 min (3s)' },
                { value: 600, label: '10 min (3s)' },
                { value: 1200, label: '20 min (3s)' },
                { value: 1800, label: '30 min (5s)' },
                { value: 2700, label: '45 min (5s)' },
                { value: 3600, label: '1 hour (5s)' },
                { value: 7200, label: '2 hours (10s)' },
                { value: 10800, label: '3 hours (10s)' },
                { value: 14400, label: '4 hours (10s)' },
                { value: 21600, label: '6 hours (10s)' },
                { value: 28800, label: '8 hours (10s)' },
                { value: 43200, label: '12 hours (10s)' },
            ],
        });

        var collectorStore = Ext.create('Ext.data.Store', {
            fields: ['value', 'label'],
            data: [
                { value: 'auto', label: 'Auto (iotop-static)' },
                { value: 'iotop-static', label: 'iotop-static' },
                { value: 'proc-io', label: '/proc/io (script)' },
            ],
        });

        var culpritsStore = Ext.create('Ext.data.Store', {
            fields: ['key', 'process', 'appName', 'wakeups', 'hits', 'readKB', 'writeKB', 'dState', 'lastSeen', 'relocationStatus'],
            data: [],
        });

        var timelineStore = Ext.create('Ext.data.Store', {
            fields: ['seq', 'time', 'devices', 'processes', 'wakeup', 'clients'],
            sorters: [{ property: 'seq', direction: 'DESC' }],
            data: [],
        });

        return {
            xtype: 'panel',
            itemId: 'diskwatchPanel',
            title: 'HDD Monitor',
            cls: 'as-page-panel',
            border: false,
            layout: {
                type: 'vbox',
                align: 'stretch',
            },
            bodyPadding: '8 16',
            items: [
                {
                    xtype: 'fieldset',
                    title: 'HDD Activity Capture (Read-Only, tmpfs)',
                    collapsible: false,
                    height: 98,
                    layout: {
                        type: 'vbox',
                        align: 'stretch',
                    },
                    items: [
                        {
                            xtype: 'container',
                            height: 32,
                            layout: {
                                type: 'hbox',
                                align: 'middle',
                            },
                            items: [
                                {
                                    xtype: 'combo',
                                    itemId: 'dwDuration',
                                    fieldLabel: 'Duration',
                                    labelWidth: 62,
                                    width: 198,
                                    store: durationStore,
                                    queryMode: 'local',
                                    displayField: 'label',
                                    valueField: 'value',
                                    value: 300,
                                    editable: false,
                                    triggerAction: 'all',
                                    margin: '0 8 0 0',
                                },
                                {
                                    xtype: 'combo',
                                    itemId: 'dwCollector',
                                    fieldLabel: 'Collector',
                                    labelWidth: 64,
                                    width: 208,
                                    store: collectorStore,
                                    queryMode: 'local',
                                    displayField: 'label',
                                    valueField: 'value',
                                    value: 'auto',
                                    editable: false,
                                    triggerAction: 'all',
                                    margin: '0 8 0 0',
                                },
                                {
                                    xtype: 'button',
                                    itemId: 'btnDwStart',
                                    text: 'Start',
                                    width: 64,
                                    margin: '0 6 0 0',
                                    handler: function () {
                                        fn.startDiskwatchCapture();
                                    },
                                },
                                {
                                    xtype: 'button',
                                    itemId: 'btnDwStop',
                                    text: 'Stop',
                                    width: 64,
                                    disabled: true,
                                    margin: '0 6 0 0',
                                    handler: function () {
                                        fn.stopDiskwatchCapture();
                                    },
                                },
                                {
                                    xtype: 'button',
                                    itemId: 'btnDwRefresh',
                                    text: 'Refresh',
                                    width: 78,
                                    margin: '0 6 0 0',
                                    handler: function () {
                                        fn.refreshDiskwatchStatus();
                                    },
                                },
                                {
                                    xtype: 'button',
                                    itemId: 'btnDwExport',
                                    text: 'Export',
                                    minWidth: 96,
                                    disabled: true,
                                    margin: '0 10 0 0',
                                    menu: [
                                        {
                                            text: 'Export JSON (Full Report)',
                                            handler: function () {
                                                fn.exportDiskwatch('json');
                                            },
                                        },
                                        {
                                            text: 'Export CSV (Summary)',
                                            handler: function () {
                                                fn.exportDiskwatch('csv_summary');
                                            },
                                        },
                                        {
                                            text: 'Export CSV (Timeline)',
                                            handler: function () {
                                                fn.exportDiskwatch('csv_timeline');
                                            },
                                        },
                                    ],
                                },
                                {
                                    xtype: 'component',
                                    itemId: 'dwProgressText',
                                    flex: 1,
                                    height: 24,
                                    style: 'font-size: 12px; line-height: 24px; color: #374151; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;',
                                    html: 'Idle',
                                },
                                {
                                    xtype: 'component',
                                    itemId: 'dwCollectorBadge',
                                    width: 125,
                                    height: 22,
                                    margin: '0 0 0 6',
                                    style: 'font-size: 11px; line-height: 18px; color: #4b5563; background: #f3f4f6; border: 1px solid #d1d5db; border-radius: 3px; padding: 1px 6px; white-space: nowrap; text-align: center;',
                                    html: 'active: —',
                                },
                            ],
                        },
                        {
                            xtype: 'container',
                            height: 24,
                            margin: '6 0 0 0',
                            layout: {
                                type: 'hbox',
                                align: 'middle',
                            },
                            items: [
                                {
                                    xtype: 'component',
                                    itemId: 'dwHddSummary',
                                    flex: 1,
                                    height: 20,
                                    style: 'font-size: 11px; color: #4b5563; line-height: 20px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;',
                                    html: 'Click <b>Start</b> to monitor physical HDD activity. All state stays in RAM (<code>/tmp</code>) and never wakes sleeping drives.',
                                },
                                {
                                    xtype: 'checkbox',
                                    itemId: 'chkDwWakeupsOnly',
                                    boxLabel: 'Wakeups only (Timeline)',
                                    hideLabel: true,
                                    submitValue: false,
                                    checked: false,
                                    margin: '0 0 0 12',
                                    listeners: {
                                        change: function () {
                                            if (fn._lastDwStatus) {
                                                fn.applyDiskwatchStatus(fn._lastDwStatus);
                                            }
                                        },
                                    },
                                },
                            ],
                        },
                    ],
                },
                {
                    xtype: 'tabpanel',
                    itemId: 'dwResultTabs',
                    flex: 1,
                    margin: '8 0 0 0',
                    border: true,
                    activeTab: 0,
                    items: [
                        {
                            xtype: 'grid',
                            itemId: 'dwCulpritsGrid',
                            title: 'Summary (Top Culprits)',
                            store: culpritsStore,
                            border: false,
                            columnLines: false,
                            viewConfig: {
                                emptyText: '<div style="padding:16px;color:#6b7280;">No HDD activity recorded yet.</div>',
                                deferEmptyText: false,
                            },
                            columns: [
                                {
                                    text: 'Process',
                                    dataIndex: 'process',
                                    flex: 1,
                                    menuDisabled: true,
                                    renderer: function (v) {
                                        return Ext.String.htmlEncode(v || '');
                                    },
                                },
                                {
                                    text: 'AppCentral',
                                    dataIndex: 'appName',
                                    width: 125,
                                    menuDisabled: true,
                                    renderer: function (v) {
                                        return v ? '<b>' + Ext.String.htmlEncode(v) + '</b>' : '<span style="color:#9ca3af;">—</span>';
                                    },
                                },
                                {
                                    text: 'Wakeups',
                                    dataIndex: 'wakeups',
                                    width: 68,
                                    align: 'right',
                                    menuDisabled: true,
                                    renderer: function (v) {
                                        var n = parseInt(v, 10) || 0;
                                        if (n > 0) {
                                            return '<b style="color:#d97706;">' + n + '</b>';
                                        }
                                        return '<span style="color:#9ca3af;">0</span>';
                                    },
                                },
                                {
                                    text: 'Hits',
                                    dataIndex: 'hits',
                                    width: 55,
                                    align: 'right',
                                    menuDisabled: true,
                                },
                                {
                                    text: 'Read',
                                    dataIndex: 'readKB',
                                    width: 75,
                                    align: 'right',
                                    menuDisabled: true,
                                    renderer: function (v) {
                                        return fn.formatDwKb(v);
                                    },
                                },
                                {
                                    text: 'Write',
                                    dataIndex: 'writeKB',
                                    width: 75,
                                    align: 'right',
                                    menuDisabled: true,
                                    renderer: function (v) {
                                        return fn.formatDwKb(v);
                                    },
                                },
                                {
                                    text: 'D-State',
                                    dataIndex: 'dState',
                                    width: 65,
                                    align: 'right',
                                    menuDisabled: true,
                                },
                                {
                                    text: 'Last Seen',
                                    dataIndex: 'lastSeen',
                                    width: 78,
                                    menuDisabled: true,
                                },
                                {
                                    text: 'Relocation',
                                    dataIndex: 'relocationStatus',
                                    width: 170,
                                    menuDisabled: true,
                                    renderer: function (v) {
                                        if (v === 'hdd_relocatable') {
                                            return '<span style="color:#b45309; font-weight:bold;">Still on HDD — can relocate</span>';
                                        }
                                        if (v === 'ssd_mounted') {
                                            return '<span style="color:#16a34a;">Mounted on SSD</span>';
                                        }
                                        return '<span style="color:#6b7280;">System / Kernel</span>';
                                    },
                                },
                            ],
                        },
                        {
                            xtype: 'grid',
                            itemId: 'dwTimelineGrid',
                            title: 'Timeline',
                            store: timelineStore,
                            border: false,
                            columnLines: false,
                            viewConfig: {
                                emptyText: '<div style="padding:16px;color:#6b7280;">No HDD wakeup events in timeline yet.</div>',
                                deferEmptyText: false,
                            },
                            listeners: {
                                itemdblclick: function (view, record) {
                                    fn.showTimelineEventDetails(record);
                                },
                            },
                            columns: [
                                {
                                    text: 'Time',
                                    dataIndex: 'seq',
                                    width: 112,
                                    sortable: true,
                                    menuDisabled: true,
                                    renderer: function (v, meta, record) {
                                        var ts = Ext.String.htmlEncode((record && record.get('time')) || '');
                                        if (record && record.get('wakeup')) {
                                            return (
                                                ts +
                                                ' <span style="background:#f97316;color:#fff;padding:0 4px;border-radius:3px;font-size:10px;font-weight:bold;">WAKE</span>'
                                            );
                                        }
                                        return ts;
                                    },
                                },
                                {
                                    text: 'HDD Devices (+R/+W)',
                                    dataIndex: 'devices',
                                    flex: 1,
                                    sortable: false,
                                    menuDisabled: true,
                                    renderer: function (v, meta) {
                                        return fn.formatDwDevicesHtml(v, meta);
                                    },
                                },
                                {
                                    text: 'Active Processes',
                                    dataIndex: 'processes',
                                    flex: 1,
                                    sortable: false,
                                    menuDisabled: true,
                                    renderer: function (v, meta, record) {
                                        var procs = v || '';
                                        var clients = (record && record.get('clients')) || '';
                                        var tipParts = ['<b>Processes:</b> ' + Ext.String.htmlEncode(procs)];
                                        if (clients) {
                                            tipParts.push('<b>Active Network Context:</b> ' + Ext.String.htmlEncode(clients));
                                        }
                                        tipParts.push('<span style="color:#6b7280;font-size:10px;">Double-click row for copyable details</span>');
                                        if (meta) {
                                            meta.tdAttr = 'data-qtip="' + Ext.String.htmlEncode(tipParts.join('<br/>')) + '"';
                                        }
                                        var out = Ext.String.htmlEncode(procs);
                                        if (clients) {
                                            out += ' <span style="color:#6b7280;font-size:11px;">(net: ' + Ext.String.htmlEncode(clients) + ')</span>';
                                        }
                                        return out;
                                    },
                                },
                            ],
                        },
                    ],
                },
            ],
        };
    },

    stopDiskwatchPolling: function () {
        this._dwPollActive = false;
        if (this._dwPollTimer) {
            clearTimeout(this._dwPollTimer);
            this._dwPollTimer = null;
        }
    },

    scheduleDiskwatchPoll: function () {
        var page = this;
        if (!page._dwPollActive) {
            return;
        }
        if (page._dwPollTimer) {
            clearTimeout(page._dwPollTimer);
        }
        page._dwPollTimer = setTimeout(function () {
            page._dwPollTimer = null;
            if (!page._dwPollActive || (page.win && page.win.isDestroyed)) {
                return;
            }
            page.refreshDiskwatchStatus(true);
        }, 2000);
    },

    startDiskwatchCapture: function () {
        var page = this;
        var combo = page.win.down('#dwDuration');
        var collectorCombo = page.win.down('#dwCollector');
        var duration = (combo && combo.getValue()) || 300;
        var collector = (collectorCombo && collectorCombo.getValue()) || 'auto';
        var btnStart = page.win.down('#btnDwStart');
        var btnStop = page.win.down('#btnDwStop');
        if (btnStart) btnStart.setDisabled(true);

        AS.ARC.ajax({
            url: AS.ARC.util.getApiUrlWithSid(page.diskwatchApiUrl, {
                act: 'start',
                duration: duration,
                collector: collector,
            }),
            method: 'POST',
            enableFailureReturn: true,
            success: function (json) {
                if (json && json.success) {
                    if (btnStop) btnStop.setDisabled(false);
                    page._dwPollActive = true;
                    page.refreshDiskwatchStatus(true);
                } else {
                    if (btnStart) btnStart.setDisabled(false);
                    var err = (json && json.result && json.result.error) || (json && json.error) || 'Failed to start HDD Monitor';
                    page.updateStatus('Error: ' + err, true);
                }
            },
            failure: function (json) {
                if (btnStart) btnStart.setDisabled(false);
                var err = (json && json.result && json.result.error) || (json && json.error) || 'Failed to start HDD Monitor';
                page.updateStatus('Error: ' + err, true);
            },
        });
    },

    stopDiskwatchCapture: function () {
        var page = this;
        var btnStop = page.win.down('#btnDwStop');
        if (btnStop) btnStop.setDisabled(true);
        page.stopDiskwatchPolling();

        AS.ARC.ajax({
            url: AS.ARC.util.getApiUrlWithSid(page.diskwatchApiUrl, { act: 'stop' }),
            method: 'POST',
            enableFailureReturn: true,
            success: function () {
                page.refreshDiskwatchStatus(false);
            },
            failure: function () {
                page.refreshDiskwatchStatus(false);
            },
        });
    },

    refreshDiskwatchStatus: function (fromPoll) {
        var page = this;
        if (page.win && page.win.isDestroyed) {
            page.stopDiskwatchPolling();
            return;
        }

        AS.ARC.ajax({
            url: AS.ARC.util.getApiUrlWithSid(page.diskwatchApiUrl, { act: 'status' }),
            method: 'GET',
            enableFailureReturn: true,
            success: function (json) {
                if (page.win && page.win.isDestroyed) {
                    page.stopDiskwatchPolling();
                    return;
                }
                if (json && json.success && json.result) {
                    try {
                        page.applyDiskwatchStatus(json.result);
                    } finally {
                        if (json.result.state === 'running') {
                            page._dwPollActive = true;
                            page.scheduleDiskwatchPoll();
                        } else {
                            page.stopDiskwatchPolling();
                        }
                    }
                } else if (fromPoll) {
                    page.stopDiskwatchPolling();
                }
            },
            failure: function () {
                page.stopDiskwatchPolling();
                var btnStart = page.win && !page.win.isDestroyed && page.win.down('#btnDwStart');
                var btnStop = page.win && !page.win.isDestroyed && page.win.down('#btnDwStop');
                var combo = page.win && !page.win.isDestroyed && page.win.down('#dwDuration');
                var collectorCombo = page.win && !page.win.isDestroyed && page.win.down('#dwCollector');
                if (btnStart) btnStart.setDisabled(false);
                if (btnStop) btnStop.setDisabled(true);
                if (combo) combo.setDisabled(false);
                if (collectorCombo) collectorCombo.setDisabled(false);
            },
        });
    },

    applyDiskwatchStatus: function (res) {
        var page = this;
        if (!page.win || page.win.isDestroyed || !res) return;

        page._lastDwStatus = res;
        var running = res.state === 'running';
        var btnStart = page.win.down('#btnDwStart');
        var btnStop = page.win.down('#btnDwStop');
        var btnExport = page.win.down('#btnDwExport');
        var combo = page.win.down('#dwDuration');
        var collectorCombo = page.win.down('#dwCollector');
        var progressEl = page.win.down('#dwProgressText');
        var badgeEl = page.win.down('#dwCollectorBadge');
        var summaryEl = page.win.down('#dwHddSummary');
        var culpritsGrid = page.win.down('#dwCulpritsGrid');
        var timelineGrid = page.win.down('#dwTimelineGrid');

        var hasExportData =
            (Ext.isArray(res.culprits) && res.culprits.length > 0) ||
            (Ext.isArray(res.timeline) && res.timeline.length > 0) ||
            res.state === 'done' ||
            res.state === 'stopped';
        if (btnStart) btnStart.setDisabled(running);
        if (btnStop) btnStop.setDisabled(!running);
        if (btnExport) btnExport.setDisabled(!hasExportData);
        if (combo) combo.setDisabled(running);
        if (collectorCombo) collectorCombo.setDisabled(running);

        if (badgeEl) {
            var col = res.collector || 'proc-io';
            badgeEl.update('active: <b>' + Ext.String.htmlEncode(col) + '</b>');
        }

        if (progressEl) {
            var stateLabel = 'Idle';
            var useHours = (parseInt(res.duration, 10) || 0) >= 3600;
            var startHm = res.startedAt && String(res.startedAt).length >= 16 ? String(res.startedAt).slice(11, 16) : '';
            var endHm = res.updatedAt && String(res.updatedAt).length >= 16 ? String(res.updatedAt).slice(11, 16) : '';
            var spanSuffix = startHm && endHm ? ' \u00b7 ' + Ext.String.htmlEncode(startHm + '\u2013' + endHm) : '';
            if (running) {
                stateLabel =
                    '<span style="color:#007dff; font-weight:bold;">Recording</span> ' +
                    page.formatDwSeconds(res.elapsed, useHours) +
                    ' / ' +
                    page.formatDwSeconds(res.duration, useHours) +
                    ' (' +
                    (res.interval || 1) +
                    's)';
            } else if (res.state === 'done') {
                stateLabel =
                    '<span style="color:#16a34a; font-weight:bold;">Completed</span> (' +
                    page.formatDwSeconds(res.elapsed, useHours) +
                    ' / ' +
                    page.formatDwSeconds(res.duration, useHours) +
                    spanSuffix +
                    ')';
            } else if (res.state === 'stopped') {
                stateLabel =
                    '<span style="color:#b45309; font-weight:bold;">Stopped</span> (' +
                    page.formatDwSeconds(res.elapsed, useHours) +
                    ' / ' +
                    page.formatDwSeconds(res.duration, useHours) +
                    spanSuffix +
                    ')';
            } else if (res.state === 'error') {
                stateLabel = '<span style="color:#cc0000; font-weight:bold;">Error:</span> ' + Ext.String.htmlEncode(res.error || '');
            }
            progressEl.update(stateLabel);
        }

        if (summaryEl) {
            var powerParts = [];
            if (Ext.isArray(res.hddPower) && res.hddPower.length > 0) {
                res.hddPower.forEach(function (d) {
                    var st = d.state || 'unknown';
                    var stColor =
                        st.indexOf('standby') === 0 || st.indexOf('sleeping') === 0
                            ? '#16a34a'
                            : st === 'unknown'
                              ? '#6b7280'
                              : '#d97706';
                    powerParts.push(
                        '<b>' + Ext.String.htmlEncode(d.disk) + '</b>: <span style="color:' + stColor + ';">' + Ext.String.htmlEncode(st) + '</span>',
                    );
                });
            } else {
                powerParts.push('no rotational HDDs detected');
            }
            var rStr = page.formatDwKb(res.hddReadKB);
            var wStr = page.formatDwKb(res.hddWriteKB);
            var wkCount = parseInt(res.wakeupCount, 10) || 0;
            var wkHtml = wkCount > 0 ? '<b style="color:#d97706;">' + wkCount + '</b>' : '<b>0</b>';
            summaryEl.update(
                'HDD Power: ' +
                    powerParts.join(', ') +
                    ' &nbsp;|&nbsp; Physical HDD I/O: <b>R ' +
                    rStr +
                    ' / W ' +
                    wStr +
                    '</b> &nbsp;|&nbsp; Wakeups: ' +
                    wkHtml +
                    ' &nbsp;|&nbsp; I/O events: <b>' +
                    (res.eventCount || 0) +
                    '</b>',
            );
        }

        if (culpritsGrid && culpritsGrid.getStore) {
            culpritsGrid.getStore().loadData(res.culprits || []);
        }
        if (timelineGrid && timelineGrid.getStore) {
            var chkWakeOnly = page.win.down('#chkDwWakeupsOnly');
            var wakeupsOnly = !!(chkWakeOnly && chkWakeOnly.getValue && chkWakeOnly.getValue());
            var rawTimeline = res.timeline || [];
            var timelineRows = [];
            for (var i = 0; i < rawTimeline.length; i++) {
                var item = rawTimeline[i];
                if (wakeupsOnly && !item.wakeup) {
                    continue;
                }
                timelineRows.push({
                    seq: i,
                    time: item.time,
                    devices: item.devices,
                    processes: item.processes,
                    wakeup: !!item.wakeup,
                    clients: item.clients || '',
                });
            }
            var tStore = timelineGrid.getStore();
            var sortDir = 'DESC';
            if (tStore.sorters && tStore.sorters.first && tStore.sorters.first()) {
                sortDir = tStore.sorters.first().direction || 'DESC';
            }
            timelineRows.sort(function (a, b) {
                return sortDir === 'ASC' ? a.seq - b.seq : b.seq - a.seq;
            });
            tStore.loadData(timelineRows);
            var totalEvents = parseInt(res.eventCount, 10) || 0;
            var nextTitle =
                rawTimeline.length > 0 && totalEvents > rawTimeline.length
                    ? 'Timeline (last ' + rawTimeline.length + ' of ' + totalEvents + ')'
                    : 'Timeline';
            if (timelineGrid.title !== nextTitle) {
                timelineGrid.title = nextTitle;
                if (timelineGrid.tab && timelineGrid.tab.setText) {
                    timelineGrid.tab.setText(nextTitle);
                } else if (timelineGrid.setTitle) {
                    timelineGrid.setTitle(nextTitle);
                }
            }
        }
    },
});


/**
 * MountFix Tweaks Tab (ExtJS 4 Mixin)
 */
Ext.define('AS.ARC.apps.MountFix.Tweaks', {
    tweaksApiUrl: AS.ARC.util.getUserAppsPath() + 'MountFix/' + 'tweaks.cgi',

    getCpuGovernorHintHtml: function (gov) {
        var descMap = {
            performance:
                '<b>performance (ADM Default):</b> Keeps CPU cores near maximum clock speed at all times for maximum responsiveness, at the cost of higher idle temperatures and power draw.',
            schedutil:
                '<b>schedutil (Recommended):</b> Modern kernel scheduler-driven scaling: lowers clocks when idle and ramps to full turbo in sub-milliseconds under load.',
            conservative:
                '<b>conservative:</b> Gradually steps clock speeds up and down rather than jumping straight to maximum. Lowest power/thermal profile among dynamic modes, with slightly slower burst ramp-up.',
        };
        var text = descMap[gov] || descMap.performance;
        return (
            text +
            ' <a href="#" class="mf-tweaks-help-link" style="color:#007dff; text-decoration:underline;">See Quick Guide (?)</a>'
        );
    },

    updateCpuGovernorHint: function (gov) {
        var hintCmp = this.win && this.win.down('#tweaksCpuHint');
        if (hintCmp && hintCmp.update) {
            hintCmp.update(this.getCpuGovernorHintHtml(gov));
        }
    },

    getSwappinessModeHintHtml: function (mode) {
        var descMap = {
            default:
                '<b>ADM Default (Off):</b> Leaves kernel <code>vm.swappiness</code>, <code>vfs_cache_pressure</code>, and writeback timers untouched on boot (ADM defaults).',
            low_swap:
                '<b>Low Swap (swappiness=1, vfs_cache_pressure=10):</b> Keeps filesystem metadata cached longer and extends dirty writeback to 60s to reduce HDD wakeups (recommended only with a UPS).',
            emergency:
                '<b>Emergency Only / Anti-HDD-Wakeup (swappiness=0, vfs_cache_pressure=100 + Docker cgroups):</b> Prevents anonymous pages (including Docker containers) from touching HDD swap unless RAM and cache are truly exhausted; extends dirty writeback to 60s (recommended only with a UPS).',
        };
        var text = descMap[mode] || descMap.default;
        return (
            text +
            ' <a href="#" class="mf-tweaks-help-link" style="color:#007dff; text-decoration:underline;">See Quick Guide (?)</a>'
        );
    },

    updateSwappinessModeHint: function (mode) {
        var hintCmp = this.win && this.win.down('#tweaksVmHint');
        if (hintCmp && hintCmp.update) {
            hintCmp.update(this.getSwappinessModeHintHtml(mode));
        }
    },

    updateTweaksStatus: function (message, isError) {
        if (!this.win || this.win.isDestroyed) return;
        var statusCont = this.win.down('#tweaksStatusInfo');
        if (!statusCont) return;

        if (!message) {
            statusCont.update('');
            return;
        }

        var color = isError ? '#cc0000' : '#007dff';
        var icon = isError ? 'alert.png' : 'common-icon_16X16_status_tip_ok.png';
        statusCont.update(
            '<span style="display:inline-flex; align-items:center; gap:5px; vertical-align:top;">' +
                '<img src="resources/images/icons/common_16x16/' +
                icon +
                '" style="width:16px; height:16px; flex-shrink:0;">' +
                '<span>' +
                Ext.String.htmlEncode(message) +
                '</span>' +
            '</span>',
        );
        if (statusCont.el) {
            statusCont.el.setStyle('color', color);
            statusCont.el.setOpacity(1);
        }
    },

    formatSwapMb: function (kb) {
        var n = parseInt(kb, 10) || 0;
        return (n / 1024).toFixed(1) + ' MB';
    },

    applyTweaksDataToUI: function (data) {
        if (!data || !this.win || this.win.isDestroyed) return;
        var cfg = data.config || {};
        var rt = data.runtime || {};
        var cfgGov = cfg.cpuGovernor || 'performance';
        var cpuSupported = !!rt.cpuFreqSupported;
        var avail = Ext.isArray(rt.availableGovernors) ? rt.availableGovernors : [];

        var cpuStatus = this.win.down('#tweaksCpuStatus');
        if (cpuStatus && cpuStatus.update) {
            if (!cpuSupported) {
                cpuStatus.update(
                    '<span style="color:#b45309;">CPU frequency scaling is unavailable on this NAS kernel (<code>cpufreq</code> sysfs not present).</span>',
                );
            } else {
                var freqs = Ext.isArray(rt.coreFreqsMhz) && rt.coreFreqsMhz.length ? rt.coreFreqsMhz.join(' / ') + ' MHz' : '—';
                cpuStatus.update(
                    'Active governor: <b>' +
                        Ext.String.htmlEncode(rt.activeGovernor || 'unknown') +
                        '</b> &nbsp;|&nbsp; Cores: <b>' +
                        Ext.String.htmlEncode(freqs) +
                        '</b>',
                );
            }
        }

        var radioIds = {
            performance: '#rbGovPerformance',
            schedutil: '#rbGovSchedutil',
            conservative: '#rbGovConservative',
        };
        ['performance', 'schedutil', 'conservative'].forEach(function (gov) {
            var rb = this.win.down(radioIds[gov]);
            if (rb && rb.setDisabled) {
                rb.setDisabled(!cpuSupported || avail.indexOf(gov) === -1);
            }
        }, this);

        var rg = this.win.down('#rgCpuGovernor');
        if (rg) {
            if (rg.suspendEvents) rg.suspendEvents();
            if (rg.setValue) rg.setValue({ cpuGovernor: cfgGov });
            if (rg.resumeEvents) rg.resumeEvents();
        }
        this.updateCpuGovernorHint(cfgGov);

        var vmStatus = this.win.down('#tweaksVmStatus');
        if (vmStatus && vmStatus.update) {
            var swapText =
                rt.swapTotalKB > 0
                    ? this.formatSwapMb(rt.swapUsedKB) + ' / ' + this.formatSwapMb(rt.swapTotalKB) + ' used'
                    : 'none active';
            var vfsText = rt.vfsCachePressure !== undefined ? String(rt.vfsCachePressure) : 'unknown';
            var dockerText = '';
            if (rt.dockerCgroupCount > 0) {
                dockerText =
                    ' &nbsp;|&nbsp; Docker cgroups=0: <b>' +
                    Ext.String.htmlEncode(String(rt.dockerCgroupZeroCount || 0)) +
                    '/' +
                    Ext.String.htmlEncode(String(rt.dockerCgroupCount)) +
                    '</b>';
            }
            vmStatus.update(
                'Live: <b>vm.swappiness=' +
                    Ext.String.htmlEncode(rt.swappiness !== undefined ? String(rt.swappiness) : 'unknown') +
                    '</b> &nbsp;|&nbsp; <b>vfs_cache_pressure=' +
                    Ext.String.htmlEncode(vfsText) +
                    '</b> &nbsp;|&nbsp; Swap: <b>' +
                    Ext.String.htmlEncode(swapText) +
                    '</b>' +
                    dockerText,
            );
        }

        var cfgSwapMode = cfg.swappinessMode || (cfg.enableSysctlTuning ? 'low_swap' : 'default');
        var swRg = this.win.down('#rgSwappinessMode');
        if (swRg) {
            if (swRg.suspendEvents) swRg.suspendEvents();
            if (swRg.setValue) swRg.setValue({ swappinessMode: cfgSwapMode });
            if (swRg.resumeEvents) swRg.resumeEvents();
        }
        this.updateSwappinessModeHint(cfgSwapMode);
    },

    loadTweaksStatus: function (silent) {
        var page = this;
        if (!silent) {
            page.updateTweaksStatus('Refreshing live status...', false);
        }

        AS.ARC.ajax({
            url: AS.ARC.util.getApiUrlWithSid(page.tweaksApiUrl, { act: 'get' }),
            method: 'GET',
            enableFailureReturn: true,
            success: function (json) {
                var btnApply = page.win && !page.win.isDestroyed && page.win.down('#btnTweaksApply');
                if (btnApply && btnApply.setDisabled) {
                    btnApply.setDisabled(false);
                }
                page.applyTweaksDataToUI(json);
                if (!silent) {
                    page.updateTweaksStatus('', false);
                }
            },
            failure: function (json) {
                var btnApply = page.win && !page.win.isDestroyed && page.win.down('#btnTweaksApply');
                if (btnApply && btnApply.setDisabled) {
                    btnApply.setDisabled(true);
                }
                var err = (json && json.result && json.result.error) || (json && json.error) || 'Failed to load tweaks status';
                page.updateTweaksStatus('Error: ' + err, true);
            },
        });
    },

    applyTweaks: function () {
        var page = this;
        var rg = page.win && page.win.down('#rgCpuGovernor');
        var swRg = page.win && page.win.down('#rgSwappinessMode');
        var rgVal = rg && rg.getValue ? rg.getValue() : null;
        var swVal = swRg && swRg.getValue ? swRg.getValue() : null;
        var selectedGov = (rgVal && rgVal.cpuGovernor) || 'performance';
        var selectedSwapMode = (swVal && swVal.swappinessMode) || 'default';

        var actionMsg = 'Applying tweaks...';
        page.maskWindow(actionMsg);

        AS.ARC.ajax({
            url: AS.ARC.util.getApiUrlWithSid(page.tweaksApiUrl, { act: 'apply' }),
            method: 'POST',
            enableFailureReturn: true,
            params: Ext.encode({
                cpuGovernor: selectedGov,
                swappinessMode: selectedSwapMode,
            }),
            success: function (json) {
                page.applyTweaksDataToUI(json);
                page.updateTweaksStatus((json && json.msg) || 'Tweaks applied successfully', false);
                page.unmaskWindow(actionMsg);
            },
            failure: function (json) {
                var err = (json && json.result && json.result.error) || (json && json.error) || 'Failed to apply tweaks';
                page.updateTweaksStatus('Error: ' + err, true);
                page.unmaskWindow(actionMsg);
            },
        });
    },

    createTweaksPanel: function () {
        var fn = this;

        return Ext.create('AS.ARC.formBase', {
            itemId: 'tweaksPanel',
            title: 'Tweaks',
            cls: 'as-page-panel',
            border: false,
            layout: 'anchor',
            autoScroll: true,
            bodyPadding: '8 16',
            items: [
                {
                    xtype: 'fieldset',
                    title: 'CPU Frequency Governor',
                    collapsible: false,
                    anchor: '100%',
                    layout: 'anchor',
                    margin: '0 0 10 0',
                    items: [
                        {
                            xtype: 'component',
                            itemId: 'tweaksCpuStatus',
                            anchor: '100%',
                            margin: '0 0 8 0',
                            style: 'font-size: 12px; color: #374151; line-height: 18px;',
                            html: 'Loading CPU governor status...',
                        },
                        {
                            xtype: 'radiogroup',
                            itemId: 'rgCpuGovernor',
                            anchor: '100%',
                            columns: 1,
                            vertical: true,
                            items: [
                                {
                                    boxLabel: 'performance (ADM Default)',
                                    name: 'cpuGovernor',
                                    inputValue: 'performance',
                                    itemId: 'rbGovPerformance',
                                    checked: true,
                                },
                                {
                                    boxLabel: 'schedutil (Recommended)',
                                    name: 'cpuGovernor',
                                    inputValue: 'schedutil',
                                    itemId: 'rbGovSchedutil',
                                },
                                {
                                    boxLabel: 'conservative',
                                    name: 'cpuGovernor',
                                    inputValue: 'conservative',
                                    itemId: 'rbGovConservative',
                                },
                            ],
                            listeners: {
                                change: function (group, newVal) {
                                    if (newVal && newVal.cpuGovernor) {
                                        fn.updateCpuGovernorHint(newVal.cpuGovernor);
                                    }
                                },
                            },
                        },
                        {
                            xtype: 'component',
                            itemId: 'tweaksCpuHint',
                            anchor: '100%',
                            margin: '6 0 4 0',
                            style: 'font-size: 11px; color: #4b5563; line-height: 16px;',
                            html: fn.getCpuGovernorHintHtml('performance'),
                            listeners: {
                                afterrender: function (cmp) {
                                    if (cmp.el && cmp.el.on) {
                                        cmp.el.on('click', function (e, target) {
                                            if (target && target.className && target.className.indexOf('mf-tweaks-help-link') !== -1) {
                                                e.preventDefault();
                                                fn.showHelpDialog();
                                            }
                                        });
                                    }
                                },
                            },
                        },
                    ],
                },
                {
                    xtype: 'fieldset',
                    title: 'Memory & Swap (Sysctl)',
                    collapsible: false,
                    anchor: '100%',
                    layout: 'anchor',
                    items: [
                        {
                            xtype: 'component',
                            itemId: 'tweaksVmStatus',
                            anchor: '100%',
                            margin: '0 0 8 0',
                            style: 'font-size: 12px; color: #374151; line-height: 18px;',
                            html: 'Loading memory status...',
                        },
                        {
                            xtype: 'radiogroup',
                            itemId: 'rgSwappinessMode',
                            anchor: '100%',
                            columns: 1,
                            vertical: true,
                            items: [
                                {
                                    boxLabel: 'ADM Default (Off)',
                                    name: 'swappinessMode',
                                    inputValue: 'default',
                                    itemId: 'rbSwapDefault',
                                    checked: true,
                                },
                                {
                                    boxLabel: 'Low Swap (swappiness=1, vfs_cache_pressure=10)',
                                    name: 'swappinessMode',
                                    inputValue: 'low_swap',
                                    itemId: 'rbSwapLow',
                                },
                                {
                                    boxLabel: 'Emergency Only / Anti-HDD-Wakeup (swappiness=0, vfs_cache_pressure=100 + Docker cgroups)',
                                    name: 'swappinessMode',
                                    inputValue: 'emergency',
                                    itemId: 'rbSwapEmergency',
                                },
                            ],
                            listeners: {
                                change: function (group, newVal) {
                                    if (newVal && newVal.swappinessMode) {
                                        fn.updateSwappinessModeHint(newVal.swappinessMode);
                                    }
                                },
                            },
                        },
                        {
                            xtype: 'component',
                            itemId: 'tweaksVmHint',
                            anchor: '100%',
                            margin: '6 0 4 0',
                            style: 'font-size: 11px; color: #4b5563; line-height: 16px;',
                            html: fn.getSwappinessModeHintHtml('default'),
                            listeners: {
                                afterrender: function (cmp) {
                                    if (cmp.el && cmp.el.on) {
                                        cmp.el.on('click', function (e, target) {
                                            if (target && target.className && target.className.indexOf('mf-tweaks-help-link') !== -1) {
                                                e.preventDefault();
                                                fn.showHelpDialog();
                                            }
                                        });
                                    }
                                },
                            },
                        },
                    ],
                },
            ],
            dockedItems: [
                {
                    xtype: 'toolbar',
                    dock: 'bottom',
                    ui: 'footer',
                    padding: '8 16',
                    layout: {
                        type: 'hbox',
                        align: 'middle',
                    },
                    items: [
                        {
                            xtype: 'component',
                            itemId: 'tweaksStatusInfo',
                            flex: 1,
                            height: 28,
                            html: '',
                            style: 'color: #333; font-size: 12px; line-height: 28px; text-align: left; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;',
                            margin: '0 12 0 0',
                        },
                        {
                            xtype: 'button',
                            text: 'Refresh',
                            itemId: 'btnTweaksRefresh',
                            width: 85,
                            handler: function () {
                                fn.loadTweaksStatus(false);
                            },
                        },
                        {
                            xtype: 'button',
                            text: 'Apply',
                            itemId: 'btnTweaksApply',
                            width: 85,
                            handler: function () {
                                fn.applyTweaks();
                            },
                        },
                        {
                            xtype: 'button',
                            text: 'Cancel',
                            width: 85,
                            handler: function () {
                                fn.win.close();
                            },
                        },
                    ],
                },
            ],
        });
    },
});


/**
 * MountFix Core
 */
Ext.define('AS.ARC.apps.MountFix.core', {
    extend: 'Ext.util.Observable',
    mixins: ['AS.ARC.apps.MountFix.Actions', 'AS.ARC.apps.MountFix.Diskwatch', 'AS.ARC.apps.MountFix.Tweaks'],

    constructor: function (config) {
        Ext.apply(this, config);
        this.maskStack = [];
        this._pollTimer = null;
        this._pollActive = false;
        this._dwPollTimer = null;
        this._dwPollActive = false;
        this._statusFadeTimer = null;
        this._validatingCount = 0;
        this._validateSeq = 0;
        this.callParent();
        this.init();
    },

    init: function () {
        var fn = this;

        // Store for the list of applications in the Sources section
        var appStore = Ext.create('Ext.data.Store', {
            fields: ['name', 'selected', 'enabled', 'status', 'sourceSize', 'targetSize', 'mounted', 'existsInTarget', 'configured', 'mismatch'],
            data: [],
        });

        // Main form panel (Tab 1: App Relocation)
        var mainPanel = Ext.create('AS.ARC.formBase', {
            itemId: 'mainPanel',
            title: 'App Relocation',
            cls: 'as-page-panel',
            border: false,
            // Change layout to vbox to manage vertical space
            layout: {
                type: 'vbox',
                align: 'stretch', // Makes items take full width
            },
            bodyPadding: '8 16',
            items: [
                // --- SECTION 1: TARGET ---
                {
                    xtype: 'fieldset',
                    title: 'Target Volume',
                    collapsible: false,
                    layout: 'anchor',
                    items: [
                        {
                            xtype: 'fieldcontainer',
                            anchor: '100%',
                            height: 28,
                            layout: {
                                type: 'hbox',
                                align: 'middle',
                            },
                            items: [
                                {
                                    flex: 1,
                                    margin: '0 8 0 0',
                                    xtype: 'combo',
                                    fieldLabel: 'Select Volume',
                                    name: 'targetVolume',
                                    store: {
                                        fields: ['volume', 'mountPoint', 'freeSpace', 'totalSpace', 'usedPercent', 'isSSD'],
                                        data: [],
                                    },
                                    queryMode: 'local',
                                    displayField: 'volume',
                                    valueField: 'volume',
                                    editable: false,
                                    triggerAction: 'all',
                                    tpl: Ext.create(
                                        'Ext.XTemplate',
                                        '<tpl for=".">',
                                        '<div class="x-boundlist-item {[!values.isSSD ? "x-item-disabled" : ""]}">',
                                        '{volume} ({mountPoint}) - {freeSpace} of {totalSpace} free, ({usedPercent} used) ',
                                        '[',
                                        '<tpl if="isSSD">SSD</tpl>',
                                        '<tpl if="!isSSD">HDD</tpl>',
                                        ']',
                                        '</div>',
                                        '</tpl>',
                                    ),
                                    listeners: {
                                        beforeselect: function (combo, record) {
                                            return record.get('isSSD');
                                        },
                                        change: function (combo, newValue) {
                                            fn.validate();
                                        },
                                    },
                                },
                                {
                                    xtype: 'button',
                                    itemId: 'btnRefresh',
                                    text: 'Refresh',
                                    width: 78,
                                    tooltip: 'Re-check mount state and recalculate disk sizes (bypasses size cache)',
                                    handler: function () {
                                        if (!fn.cgiConfig || !fn.cgiConfig.config) {
                                            fn.loadConfig();
                                        } else {
                                            fn.validate(null, false, { forceRefresh: true });
                                        }
                                    },
                                },
                            ],
                        },
                    ],
                },

                // --- SECTION 2: SOURCES (Grid with applications) ---
                {
                    xtype: 'fieldset',
                    title: 'Sources & Applications',
                    flex: 1,
                    layout: 'fit',
                    margin: '8 0',
                    items: [
                        {
                            xtype: 'grid',
                            itemId: 'appGrid',
                            store: appStore,
                            border: true,
                            columnLines: false,
                            scrollable: true,
                            // ExtJS 4 fieldset+fit does not subtract legend height (~28px), clipping the last grid row without bottom padding
                            padding: '0 0 28 0',
                            // Running apps stay selectable (need select to Unmount).
                            // x-item-disabled blocked clicks — do not use it on rows.
                            viewConfig: {
                                getRowClass: function (record) {
                                    return record.get('enabled') ? 'mf-app-running' : '';
                                },
                            },
                            selModel: {
                                allowDeselect: true,
                                listeners: {
                                    selectionchange: function (sm, selected) {
                                        fn.selectedApp = selected.length > 0 ? selected[0] : null;
                                        fn.updateActionsUI();
                                    },
                                },
                            },
                            columns: [
                                {
                                    xtype: 'checkcolumn',
                                    text: 'Boot',
                                    dataIndex: 'selected',
                                    width: 55,
                                    resizable: false,
                                    processEvent: function () {
                                        return false;
                                    },
                                },
                                {
                                    xtype: 'checkcolumn',
                                    text: 'Enabled',
                                    dataIndex: 'enabled',
                                    width: 82,
                                    resizable: false,
                                    processEvent: function () {
                                        return false;
                                    },
                                    renderer: function (value) {
                                        var color = value ? '#16a34a' : '#6b7280';
                                        var text = value ? 'Running' : 'Stopped';
                                        return '<span style="color:' + color + '; font-size:11px;">● ' + text + '</span>';
                                    },
                                },
                                {
                                    text: 'Application Name',
                                    dataIndex: 'name',
                                    flex: 1,
                                    menuDisabled: true,
                                },
                                {
                                    text: 'Current Status',
                                    dataIndex: 'status',
                                    width: 145,
                                    renderer: function (v, m, row) {
                                        var data = row.data;
                                        if (data.mismatch === 'mounted_not_configured') {
                                            return '<span style="color:#d97706;" title="Mounted now, will not mount after reboot">Mounted (not in boot)</span>';
                                        }
                                        if (data.mismatch === 'configured_not_mounted') {
                                            return '<span style="color:#d97706;" title="Configured for boot, but not currently mounted">Not mounted (in boot)</span>';
                                        }
                                        var val = data.mounted ? 'Mounted' : data.enabled ? 'Not ready' : 'Ready';
                                        var color = val === 'Ready' ? 'green' : 'gray';
                                        return '<span style="color:' + color + ';">' + val + '</span>';
                                    },
                                },
                                {
                                    text: 'Source Size',
                                    dataIndex: 'sourceSize',
                                    width: 90,
                                    align: 'right',
                                    menuDisabled: true,
                                    renderer: function (v) {
                                        if (v === '...') return '<span style="color:#9ca3af;">...</span>';
                                        return v && v !== '0' ? v : '<span style="color:#9ca3af;">—</span>';
                                    },
                                },
                                {
                                    text: 'Target Size',
                                    dataIndex: 'targetSize',
                                    width: 90,
                                    align: 'right',
                                    menuDisabled: true,
                                    renderer: function (v) {
                                        if (v === '...') return '<span style="color:#9ca3af;">...</span>';
                                        return v && v !== '0' ? v : '<span style="color:#9ca3af;">—</span>';
                                    },
                                },
                                {
                                    text: 'Mounted on',
                                    dataIndex: 'mounted',
                                    flex: 1,
                                    menuDisabled: true,
                                    renderer: val => val && val.target,
                                },
                            ],
                        },
                    ],
                },

                // --- SECTION 3: MISC ---
                {
                    xtype: 'fieldset',
                    title: 'Options',
                    items: [
                        {
                            xtype: 'fieldcontainer',
                            layout: 'hbox',
                            defaultType: 'button',
                            defaults: {
                                margin: '0 8 0 0',
                            },
                            items: [
                                {
                                    xtype: 'button',
                                    text: 'Copy to target',
                                    itemId: 'btnCopyToTarget',
                                    handler: function () {
                                        fn.migrateSelectedApp();
                                    },
                                },
                                {
                                    xtype: 'button',
                                    text: 'Mount',
                                    itemId: 'btnMount',
                                    handler: function () {
                                        fn.mountSelectedApp();
                                    },
                                },
                                {
                                    xtype: 'button',
                                    text: 'Unmount',
                                    itemId: 'btnUnmount',
                                    handler: function () {
                                        fn.unmountSelectedApp();
                                    },
                                },
                                {
                                    xtype: 'button',
                                    text: 'Sync back',
                                    itemId: 'btnSyncBack',
                                    handler: function () {
                                        fn.syncBackSelectedApp();
                                    },
                                },
                                {
                                    xtype: 'button',
                                    text: 'Delete target',
                                    itemId: 'btnDeleteTarget',
                                    margin: '0 0 0 8',
                                    handler: function () {
                                        fn.deleteSelectedAppTarget();
                                    },
                                },
                            ],
                        },
                        {
                            xtype: 'component',
                            itemId: 'actionHint',
                            margin: '6 0 0 0',
                            height: 18,
                            style: 'color: #b45309; font-size: 11px; line-height: 18px;',
                            html: '&nbsp;',
                        },
                    ],
                },
            ],

            // --- FOOTER ---
            dockedItems: [
                {
                    xtype: 'toolbar',
                    dock: 'bottom',
                    ui: 'footer',
                    padding: '8 16',
                    layout: {
                        type: 'hbox',
                        align: 'middle',
                    },
                    items: [
                        {
                            xtype: 'component',
                            itemId: 'displayVersion',
                            html: '',
                            height: 28,
                            style: 'color: #888; font-size: 11px; line-height: 28px;',
                        },
                        {
                            xtype: 'component',
                            itemId: 'statusInfo',
                            flex: 1,
                            height: 28,
                            html: '',
                            style: 'color: #333; font-size: 12px; line-height: 28px; text-align: right; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;',
                            margin: '0 14 0 12',
                        },
                        {
                            xtype: 'button',
                            text: 'Apply',
                            itemId: 'btnApply',
                            width: 85,
                            handler: function () {
                                fn.saveConfig();
                            },
                        },
                        {
                            xtype: 'button',
                            text: 'Cancel',
                            width: 85,
                            handler: function () {
                                fn.win.close();
                            },
                        },
                    ],
                },
            ],
        });

        // Compute balanced desktop window size (~80% viewport width & height)
        var vh = (Ext.Element && Ext.Element.getViewportHeight ? Ext.Element.getViewportHeight() : window.innerHeight) || 720;
        var vw = (Ext.Element && Ext.Element.getViewportWidth ? Ext.Element.getViewportWidth() : window.innerWidth) || 1024;
        var winHeight = Math.max(540, Math.min(Math.floor(vh * 0.8), vh - 90));
        var winWidth = Math.max(760, Math.min(Math.floor(vw * 0.8), vw - 40));

        // Top-level tabs: App Relocation + Tweaks + HDD Monitor
        var tweaksPanel = fn.createTweaksPanel();
        var diskwatchPanel = fn.createDiskwatchPanel();
        var mainTabPanel = Ext.create('Ext.tab.Panel', {
            itemId: 'mfTabPanel',
            border: false,
            activeTab: 0,
            items: [mainPanel, tweaksPanel, diskwatchPanel],
            listeners: {
                tabchange: function (tp, newCard) {
                    if (newCard && newCard.itemId === 'tweaksPanel') {
                        fn.loadTweaksStatus(false);
                    } else if (newCard && newCard.itemId === 'diskwatchPanel') {
                        fn.refreshDiskwatchStatus(false);
                    }
                },
            },
        });

        // Creating window through ADM desktop
        this.win = this.desktop.createWindow({
            app: fn.app,
            id: fn.id,
            title: 'MountFix',
            width: winWidth,
            height: winHeight,
            minWidth: 760,
            layout: 'fit',
            taskIcon: '../apps/MountFix/images/icon-app-task.png',
            // ADM AS.ARC.appWindow reads exTitleButtons (not tools) and applies cls to the inner <img>
            exTitleButtons: [
                {
                    cls: 'x-tool-question',
                    tooltip: 'MountFix Quick Guide',
                    handler: function () {
                        fn.showHelpDialog();
                    },
                },
            ],
            items: [mainTabPanel],
        });

        // Attach via win.on() so AS.ARC.appWindow.prototype.listeners (Ps scrollbars, resize, focus) is preserved
        this.win.on('afterrender', function () {
            fn.loadConfig();
        });
        this.win.on('beforeclose', function () {
            fn.stopMigrationMonitor();
            fn.stopDiskwatchPolling();
            if (fn._statusFadeTimer) {
                clearTimeout(fn._statusFadeTimer);
                fn._statusFadeTimer = null;
            }
        });
    },
});


/**
 * MountFix Main Class - app launcher
 */
Ext.define('AS.ARC.apps.MountFix.main', {
    extend: 'AS.ARC._appBase',

    appTag: 'MountFix',
    title: 'MountFix',
    appMaxNum: 1,
    appOpenNum: 0,
    appIsReady: true,
    appWins: [],

    createWindow: function () {
        var desktop = this.core.getDesktop(),
            app = this;

        if (this.appOpenNum === this.appMaxNum || !this.appIsReady) {
            if (this.appWins[0]) this.appWins[0].show();
            return;
        }

        this.appIsReady = false;

        var mountFixCore = new AS.ARC.apps.MountFix.core({
            app: this,
            desktop: desktop,
            id: 'app-MountFix-win',
        });

        mountFixCore.win.on('render', function () {
            app.appOpenNum++;
            app.appIsReady = true;
        });

        mountFixCore.win.on('beforeclose', function () {
            app.appOpenNum--;
            app.appIsReady = true;
            app.appWins = [];
        });

        mountFixCore.win.show();
        this.appWins.push(mountFixCore.win);
    },
});


