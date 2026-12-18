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
                    autoScroll: true,
                    bodyStyle: 'height: 100%; box-sizing: border-box; overflow-y: auto !important;',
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
