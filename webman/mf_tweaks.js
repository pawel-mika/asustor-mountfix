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
