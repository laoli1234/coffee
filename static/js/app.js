// 全局状态
let currentRemoteDir = '/tmp';
let socket;
let terminal;
let fitAddon;

// 页面加载完成后加载已保存主机
document.addEventListener('DOMContentLoaded', () => {
    initTerminal();
    loadSavedHosts();
    initWebSocket();
});

function initTerminal() {
    terminal = new Terminal({
        cursorBlink: true,
        fontSize: 14,
        fontFamily: 'Courier New, monospace',
        theme: {
            background: '#000000',
            foreground: '#ffffff'
        }
    });
    fitAddon = new FitAddon.FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(document.getElementById('ssh-terminal'));
    fitAddon.fit();

    terminal.onData(data => {
        if (socket && socket.connected) {
            socket.emit('ssh_input', { data: data });
            
            // 如果输入是回车 (\r)，延迟 300ms 自动发送 pwd 以同步路径
            if (data === '\r') {
                setTimeout(() => {
                    socket.emit('ssh_input', { data: 'pwd\n' });
                }, 300);
            }
        }
    });

    window.addEventListener('resize', () => {
        fitAddon.fit();
        const dims = fitAddon.proposeDimensions();
        if (dims && socket && socket.connected) {
            socket.emit('resize_terminal', { cols: dims.cols, rows: dims.rows });
        }
    });
    
    terminal.writeln('终端就绪，请连接服务器...');
}

let monitorInterval = null;

function switchSubTab(tabId) {
    // 切换页面显示
    document.querySelectorAll('.page-container').forEach(p => p.classList.remove('page-active'));
    document.getElementById(tabId).classList.add('page-active');
    
    // 切换按钮激活状态
    document.querySelectorAll('#sub-nav-tabs .nav-link').forEach(btn => btn.classList.remove('active'));
    const activeBtn = document.querySelector(`button[onclick="switchSubTab('${tabId}')"]`);
    if (activeBtn) activeBtn.classList.add('active');

    // 清理之前的定时器
    if (monitorInterval) {
        clearInterval(monitorInterval);
        monitorInterval = null;
    }

    // 如果切换回主机管理 Tab，重新适配终端
    if (tabId === 'host-tab') {
        setTimeout(() => {
            fitAddon.fit();
            const dims = fitAddon.proposeDimensions();
            if (dims && socket && socket.connected) {
                socket.emit('resize_terminal', { cols: dims.cols, rows: dims.rows });
            }
        }, 100);
    } else if (tabId === 'monitor-tab') {
        // 切换到监控页时立即刷新，并开启 10s 定时刷新
        refreshHostInfo();
        monitorInterval = setInterval(() => {
            const host = document.getElementById('host').value;
            if (host && socket && socket.connected) {
                refreshHostInfo(true); // 静默刷新
            }
        }, 10000);
    }
}

// 切换顶级导航
function switchMainTab(type) {
    const subNavRow = document.getElementById('sub-nav-row');
    const navRegister = document.getElementById('nav-register');
    const navSingle = document.getElementById('nav-single');

    document.querySelectorAll('.nav-pills .nav-link').forEach(btn => btn.classList.remove('active'));

    if (type === 'register') {
        navRegister.classList.add('active');
        subNavRow.style.display = 'none'; // 隐藏子 Tab 导航
        document.querySelectorAll('.page-container').forEach(p => p.classList.remove('page-active'));
        document.getElementById('register-tab').classList.add('page-active');
    } else if (type === 'single') {
        navSingle.classList.add('active');
        subNavRow.style.display = 'flex'; // 显示子 Tab 导航
        // 默认显示主机管理子 Tab
        switchSubTab('host-tab');
    } else if (type === 'batch') {
        document.getElementById('nav-batch').classList.add('active');
        subNavRow.style.display = 'none'; // 批量管理有自己的二级导航
        document.querySelectorAll('.page-container').forEach(p => p.classList.remove('page-active'));
        document.getElementById('batch-tab').classList.add('page-active');
        // 默认显示批量监控
        switchBatchSubTab('batch-monitor');
    }
}

// 切换批量管理下的二级 Tab
function switchBatchSubTab(sectionId) {
    document.querySelectorAll('.batch-section').forEach(s => s.style.display = 'none');
    document.getElementById(sectionId + '-section').style.display = 'block';
    
    document.querySelectorAll('#batch-sub-nav .nav-link').forEach(btn => btn.classList.remove('active'));
    document.getElementById('btn-' + sectionId).classList.add('active');

    if (sectionId === 'batch-monitor') {
        refreshAllHostsStatus();
    } else if (sectionId === 'batch-install') {
        loadBatchInstallHosts();
    }
}

// 批量监控逻辑
async function refreshAllHostsStatus() {
    const tbody = document.getElementById('batch-monitor-body');
    const refreshBtn = document.getElementById('btn-refresh-all');
    
    if (refreshBtn) refreshBtn.disabled = true;
    
    try {
        const response = await fetch('/api/batch/hosts-status', { method: 'POST' });
        const data = await response.json();
        
        if (data.length === 0) {
            tbody.innerHTML = '<tr><td colspan="8" class="text-center py-4 text-muted">暂无保存的主机，请先去“主机登记”页面添加</td></tr>';
            return;
        }

        tbody.innerHTML = data.map(h => {
            const statusClass = h.online ? 'status-online' : 'status-offline';
            return `
                <tr>
                    <td class="text-center"><span class="status-dot ${statusClass}"></span></td>
                    <td>
                        <div class="fw-bold">${h.name || h.host}</div>
                        <div class="text-muted small">${h.username}@${h.host}</div>
                    </td>
                    <td>${h.os || (h.online ? '-' : '<span class="text-danger">离线</span>')}</td>
                    <td>${h.cpu_load ? h.cpu_load + '%' : '-'}</td>
                    <td>${h.memory || '-'}</td>
                    <td>${h.disk || '-'}</td>
                    <td>${h.uptime || '-'}</td>
                    <td>
                        <button onclick="quickConnect('${h.host}', '${h.username}')" class="btn btn-xs btn-outline-primary p-0 px-2" style="font-size: 0.7rem;">连接</button>
                    </td>
                </tr>
            `;
        }).join('');
    } catch (error) {
        console.error("批量获取状态失败:", error);
        tbody.innerHTML = `<tr><td colspan="8" class="text-center py-4 text-danger">获取状态失败: ${error}</td></tr>`;
    } finally {
        if (refreshBtn) refreshBtn.disabled = false;
    }
}

function quickConnect(host, username) {
    // 自动填充并切换到单机管理
    const savedHosts = JSON.parse(localStorage.getItem('saved_hosts_cache') || '[]');
    const target = savedHosts.find(h => h.host === host && h.username === username);
    
    document.getElementById('host').value = host;
    document.getElementById('username').value = username;
    if (target) document.getElementById('password').value = target.password;
    
    switchMainTab('single');
    testConnection();
}

// 批量安装主机列表加载
async function loadBatchInstallHosts() {
    const container = document.getElementById('batch-install-hosts-list');
    try {
        const response = await fetch('/api/hosts');
        const hosts = await response.json();
        
        // 缓存一下主机信息以便 quickConnect 使用
        localStorage.setItem('saved_hosts_cache', JSON.stringify(hosts));

        if (hosts.length === 0) {
            container.innerHTML = '<div class="p-4 text-center text-muted">请先登记主机</div>';
            return;
        }

        container.innerHTML = hosts.map((h, index) => `
            <div class="batch-host-checkbox-item">
                <div class="form-check">
                    <input class="form-check-input host-checkbox" type="checkbox" value="${h.host}|${h.username}" id="chk-${index}">
                    <label class="form-check-label" for="chk-${index}">
                        <span class="fw-bold">${h.name || h.host}</span><br>
                        <span class="text-muted small">${h.username}@${h.host}</span>
                    </label>
                </div>
            </div>
        `).join('');
    } catch (error) {
        container.innerHTML = `<div class="p-4 text-danger">加载失败: ${error}</div>`;
    }
}

function toggleSelectAllHosts(checkbox) {
    document.querySelectorAll('.host-checkbox').forEach(cb => cb.checked = checkbox.checked);
}

async function startBatchTask(forcedType) {
    const selectedCheckboxes = document.querySelectorAll('.host-checkbox:checked');
    const swSelect = document.getElementById('batch-software-select');
    const dockerMode = document.getElementById('batch-docker-mode').value;
    const dockerSelect = document.getElementById('batch-docker-select');
    const dockerCustomInput = document.getElementById('batch-docker-custom-input');
    
    if (selectedCheckboxes.length === 0) {
        alert("请至少选择一个目标主机！");
        return;
    }
    
    let taskType = '';
    let taskName = '';
    let mode = 'default';
    
    if (forcedType === 'sw') {
        if (!swSelect.value) {
            alert("请选择要安装的软件！");
            return;
        }
        taskType = 'sw';
        taskName = swSelect.value.split(':')[1];
    } else if (forcedType === 'docker') {
        if (dockerMode === 'custom') {
            if (!dockerCustomInput.value.trim()) {
                alert("请输入自定义镜像地址！");
                return;
            }
            taskType = 'docker';
            taskName = dockerCustomInput.value.trim();
            mode = 'custom';
        } else {
            if (!dockerSelect.value) {
                alert("请选择预设镜像！");
                return;
            }
            taskType = 'docker';
            taskName = dockerSelect.value.split(':')[1];
            mode = 'default';
        }
    }

    const selectedHosts = Array.from(selectedCheckboxes).map(cb => {
        const [host, username] = cb.value.split('|');
        return { host, username };
    });

    const taskLabel = taskType === 'sw' ? `安装软件: ${taskName}` : `部署 Docker: ${taskName}`;
    if (!confirm(`确定要在选中的 ${selectedHosts.length} 台主机上执行任务吗？\n任务内容: ${taskLabel}`)) return;

    const resultsContainer = document.getElementById('batch-task-results');
    resultsContainer.innerHTML = '<div class="p-4 text-center"><div class="spinner-border text-primary" role="status"></div><div class="mt-2">正在下发任务，请稍候...</div></div>';

    try {
        const response = await fetch('/api/batch/install', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                hosts: selectedHosts,
                type: taskType,
                name: taskName,
                mode: mode
            })
        });
        const data = await response.json();
        
        if (data.success) {
            renderBatchTaskResults(data.results);
        } else {
            resultsContainer.innerHTML = `<div class="alert alert-danger m-3">${data.message}</div>`;
        }
    } catch (error) {
        resultsContainer.innerHTML = `<div class="alert alert-danger m-3">任务请求失败: ${error}</div>`;
    }
}

function renderBatchTaskResults(results) {
    const container = document.getElementById('batch-task-results');
    container.innerHTML = results.map(r => `
        <div class="list-group-item">
            <div class="d-flex justify-content-between align-items-center mb-1">
                <span class="fw-bold">${r.host}</span>
                <span class="badge ${r.success ? 'bg-success' : 'bg-danger'}">${r.success ? '成功' : '失败'}</span>
            </div>
            <div class="small ${r.success ? 'text-success' : 'text-danger'}">${r.message}</div>
            ${r.output ? `<pre class="mt-2 p-2 bg-light rounded" style="font-size: 0.7rem; max-height: 100px; overflow-y: auto;">${r.output}</pre>` : ''}
        </div>
    `).join('');
}

function clearBatchLogs() {
    document.getElementById('batch-task-results').innerHTML = '<div class="p-4 text-center text-muted">已清空日志</div>';
}

function toggleBatchDockerInput(mode) {
    document.getElementById('batch-docker-default-container').style.display = (mode === 'default' ? 'block' : 'none');
    document.getElementById('batch-docker-custom-container').style.display = (mode === 'custom' ? 'block' : 'none');
}

// 主机登记逻辑
async function registerHost() {
    const host = document.getElementById('reg-host').value;
    const username = document.getElementById('reg-username').value;
    const password = document.getElementById('reg-password').value;
    const name = document.getElementById('reg-name').value;

    if (!host || !username || !password) {
        alert("请填写完整的登记信息！");
        return;
    }

    try {
        const response = await fetch('/api/hosts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host, username, password, name })
        });
        const data = await response.json();
        if (data.success) {
            alert("主机登记成功！");
            // 清空输入
            document.getElementById('reg-host').value = '';
            document.getElementById('reg-username').value = '';
            document.getElementById('reg-password').value = '';
            document.getElementById('reg-name').value = '';
            // 刷新所有页面的主机列表
            loadSavedHosts();
        } else {
            alert("保存失败: " + data.message);
        }
    } catch (error) {
        alert("登记错误: " + error);
    }
}

function initWebSocket() {
    socket = io();

    socket.on('ssh_output', (data) => {
        terminal.write(data.data);
        
        // 剥离 ANSI 颜色代码后再匹配路径
        const cleanData = data.data.replace(/\x1B\[[0-9;]*[mK]/g, '');
        // 匹配单独占一行的绝对路径 (pwd 的典型输出)
        const pathMatch = cleanData.match(/^(\/[^ \n\r\t]+)[\r\n]/m);
        if (pathMatch) {
            updateRemoteDirUI(pathMatch[1]);
        }
    });

    socket.on('ssh_connect_status', (data) => {
        logToSystem(data.message, data.success ? 'success' : 'error');
        if (data.success) {
            const host = document.getElementById('host').value;
            const username = document.getElementById('username').value;
            document.getElementById('active-host-display').textContent = `${username}@${host}`;
            document.getElementById('terminal-title').textContent = `SSH 终端 (${username}@${host})`;

            // 连接成功后自动刷新一次状态
            refreshHostInfo();

            // 连接成功后调整一次大小
            const dims = fitAddon.proposeDimensions();
            if (dims) {
                socket.emit('resize_terminal', { cols: dims.cols, rows: dims.rows });
            }
        }
    });
}

// 移除旧的 switchToPage 和 handleNavClick 函数
function updateRemoteDirUI(newDir) {
    if (!newDir) return;
    if (!newDir.startsWith('/')) return;
    
    currentRemoteDir = newDir.trim().replace(/\/+$/, '') || '/';
    const displayPath = currentRemoteDir === '/' ? '/' : currentRemoteDir + '/';
    
    document.getElementById('upload-path').value = displayPath;
    const downloadInput = document.getElementById('download-path');
    if (!downloadInput.value || downloadInput.value.endsWith('/')) {
        downloadInput.value = displayPath;
    }
    
    const dirBadge = document.getElementById('current-dir-badge');
    if (dirBadge) {
        dirBadge.textContent = currentRemoteDir;
        dirBadge.title = currentRemoteDir;
    }
}

function logToSystem(message, type = 'info') {
    const containers = document.querySelectorAll('.system-logs-container');
    const timestamp = new Date().toLocaleTimeString();
    const formattedMessage = message.split('\n').join('<br>');
    
    containers.forEach(container => {
        const entry = document.createElement('div');
        entry.style.color = type === 'error' ? '#ff4d4d' : (type === 'success' ? '#00ff00' : '#ffffff');
        entry.style.marginBottom = '5px';
        entry.innerHTML = `<span style="color: #888;">[${timestamp}]</span> ${formattedMessage}`;
        container.appendChild(entry);
        container.scrollTop = container.scrollHeight;
    });
}

function clearSystemLogs() {
    const containers = document.querySelectorAll('.system-logs-container');
    containers.forEach(container => {
        container.innerHTML = '<div class="p-2">等待任务...</div>';
    });
}

function logCommandDetails(data, target = 'system') {
    if (target === 'ssh') {
        if (data.output && data.output.trim()) terminal.writeln(data.output.trim());
        if (data.error && data.error.trim()) terminal.writeln(data.error.trim());
        return;
    }
    const logger = logToSystem;
    if (data.output && data.output.trim()) {
        logger("--- 标准输出 (stdout) ---", 'info');
        logger(data.output.trim(), 'info');
    }
    if (data.error && data.error.trim()) {
        logger("--- 错误输出 (stderr) ---", 'error');
        logger(data.error.trim(), 'error');
    }
}

async function loadSavedHosts() {
    try {
        const response = await fetch('/api/hosts');
        const hosts = await response.json();
        
        // 渲染到两个地方：1. 单主机管理侧边栏  2. 主机登记页列表
        const listContainer = document.getElementById('saved-hosts-list');
        const regListContainer = document.getElementById('register-hosts-list');
        
        const html = hosts.length === 0 ? 
            '<div class="p-3 text-center text-muted">暂无保存的主机</div>' :
            hosts.map(h => `
                <div class="saved-host-item">
                    <div class="saved-host-info" onclick="selectHost('${h.host}', '${h.username}', '${h.password}', '${h.name || ''}')">
                        <span class="saved-host-name">${h.name || h.host}</span>
                        <span class="saved-host-meta">${h.username}@${h.host}</span>
                    </div>
                    <button onclick="deleteHost('${h.host}', '${h.username}')" class="btn btn-sm text-danger">&times;</button>
                </div>
            `).join('');

        if (listContainer) listContainer.innerHTML = html;
        if (regListContainer) regListContainer.innerHTML = html;
    } catch (error) {
        console.error("加载主机列表失败:", error);
    }
}

function selectHost(host, username, password, name) {
    document.getElementById('host').value = host;
    document.getElementById('username').value = username;
    document.getElementById('password').value = password;
    document.getElementById('name').value = name || '';
    logToSystem(`已加载保存的主机: ${name || host}`, 'success');
    testConnection(); // 自动连接
}

async function deleteHost(host, username) {
    if (!confirm(`确定要删除主机 ${username}@${host} 吗？`)) return;
    
    try {
        const response = await fetch('/api/hosts/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host, username })
        });
        const data = await response.json();
        if (data.success) {
            loadSavedHosts();
            logToSystem(`主机已从保存列表移除`, 'info');
        }
    } catch (error) {
        logToSystem(`删除失败: ${error}`, 'error');
    }
}

async function saveCurrentHost() {
    const host = document.getElementById('host').value;
    const username = document.getElementById('username').value;
    const password = document.getElementById('password').value;
    const name = document.getElementById('name').value;

    try {
        await fetch('/api/hosts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host, username, password, name })
        });
        loadSavedHosts();
    } catch (error) {
        console.error("保存主机失败:", error);
    }
}

function updateHostInfoDisplay(info) {
    const container = document.getElementById('host-info-container');
    const statusBadge = document.getElementById('connection-status');
    const refreshBtn = document.getElementById('btn-refresh');
    
    if (statusBadge) {
        statusBadge.textContent = "已连接";
        statusBadge.className = "badge bg-success status-badge";
    }
    if (refreshBtn) refreshBtn.style.display = "block";

    container.innerHTML = `
        <div class="mb-3">
            <div class="info-label fw-bold small text-muted">主机名 / 操作系统</div>
            <div class="info-value text-primary">${info.hostname} (${info.os})</div>
        </div>
        <div class="mb-3">
            <div class="info-label fw-bold small text-muted">内核 / 运行时间</div>
            <div class="info-value">${info.kernel} | ${info.uptime}</div>
        </div>
        <hr>
        <div class="mb-3">
            <div class="info-label fw-bold small text-muted">CPU 负载</div>
            <div class="progress" style="height: 15px;">
                <div class="progress-bar bg-warning" role="progressbar" style="width: ${info.cpu_load}%" aria-valuenow="${info.cpu_load}" aria-valuemin="0" aria-valuemax="100">${info.cpu_load}%</div>
            </div>
        </div>
        <div class="mb-3">
            <div class="info-label fw-bold small text-muted">内存使用 (已用/总量)</div>
            <div class="info-value text-info">${info.memory}</div>
        </div>
        <div class="mb-3">
            <div class="info-label fw-bold small text-muted">根分区磁盘 (已用/总量)</div>
            <div class="info-value text-danger">${info.disk}</div>
        </div>
    `;

    // 更新进程列表
    const processBody = document.getElementById('process-list-body');
    if (processBody && info.processes) {
        if (info.processes.length === 0) {
            processBody.innerHTML = '<tr><td colspan="5" class="text-center text-muted">暂无进程数据</td></tr>';
        } else {
            processBody.innerHTML = info.processes.map(p => `
                <tr>
                    <td>${p.pid}</td>
                    <td>${p.user}</td>
                    <td><span class="badge ${parseFloat(p.cpu) > 50 ? 'bg-danger' : 'bg-success'}">${p.cpu}%</span></td>
                    <td>${p.mem}%</td>
                    <td class="text-truncate" style="max-width: 200px;" title="${p.command}">${p.command}</td>
                </tr>
            `).join('');
        }
    }

    // 更新 Docker 容器列表 (表格形式)
    const dockerBody = document.getElementById('docker-container-body');
    if (dockerBody && info.docker_containers) {
        if (info.docker_containers.length === 0) {
            dockerBody.innerHTML = '<tr><td colspan="4" class="text-center text-muted">未运行 Docker 或暂无容器</td></tr>';
        } else {
            dockerBody.innerHTML = info.docker_containers.map(c => `
                <tr>
                    <td class="fw-bold">${c.name}</td>
                    <td class="text-muted small">${c.image}</td>
                    <td><span class="badge ${c.status.includes('Up') ? 'bg-success' : 'bg-secondary'}">${c.status}</span></td>
                    <td class="small">${c.ports || '-'}</td>
                </tr>
            `).join('');
        }
    }

    // 更新软件状态 (侧边栏/软件安装页)
    if (info.software_status) {
        for (const [sw, installed] of Object.entries(info.software_status)) {
            const statusEl = document.getElementById(`status-${sw}`);
            const btnEl = document.getElementById(`btn-${sw}`);
            if (statusEl) {
                statusEl.textContent = installed ? "已安装" : "未安装";
                statusEl.className = installed ? "badge bg-success ms-1" : "badge bg-secondary ms-1";
            }
            if (btnEl) {
                btnEl.disabled = installed;
                btnEl.textContent = installed ? "已就绪" : "安装";
            }
        }
    }

    // 更新 Docker 快速部署状态
    if (info.docker_status) {
        for (const [img, status] of Object.entries(info.docker_status)) {
            const statusEl = document.getElementById(`docker-status-${img}`);
            const btnEl = document.getElementById(`btn-docker-${img}`);
            if (statusEl) {
                statusEl.textContent = status;
                statusEl.className = status.includes("Up") ? "text-success small" : "text-muted small";
            }
            if (btnEl) {
                const isRunning = status.includes("Up");
                btnEl.disabled = isRunning || status === "未安装 Docker";
                btnEl.textContent = isRunning ? "运行中" : "部署";
            }
        }
    }
}

async function testConnection() {
    const host = document.getElementById('host').value;
    const username = document.getElementById('username').value;
    const password = document.getElementById('password').value;

    if (!host || !username || !password) {
        alert("请填写完整的服务器配置信息！");
        return;
    }

    logToSystem(`正在尝试连接到 ${host}...`);
    try {
        const response = await fetch('/api/connect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host, username, password })
        });
        const data = await response.json();
        logToSystem(data.message, data.success ? 'success' : 'error');
        
        if (data.success) {
            // 如果勾选了保存，则调用保存接口
            if (document.getElementById('save-host-check').checked) {
                saveCurrentHost();
            }
            if (data.host_info) {
                updateHostInfoDisplay(data.host_info);
            }
            
            // 建立 WebSocket SSH 会话
            socket.emit('connect_ssh', { host, username, password });
            
            // 延迟发送一个 pwd 命令以初始化路径同步
            setTimeout(() => {
                socket.emit('ssh_input', { data: 'pwd\n' });
            }, 1000);
        }
    } catch (error) {
        logToSystem(`连接错误: ${error}`, 'error');
    }
}

async function refreshHostInfo(silent = false) {
    const host = document.getElementById('host').value;
    const username = document.getElementById('username').value;
    const password = document.getElementById('password').value;

    if (!host) return;

    if (!silent) logToSystem(`正在刷新主机状态...`);
    try {
        const response = await fetch('/api/host-info', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host, username, password })
        });
        const data = await response.json();
        if (data.success && data.host_info) {
            updateHostInfoDisplay(data.host_info);
            if (!silent) logToSystem(`状态刷新完成`, 'success');
        }
    } catch (error) {
        if (!silent) logToSystem(`刷新错误: ${error}`, 'error');
    }
}

async function installSoftware(software) {
    const host = document.getElementById('host').value;
    const username = document.getElementById('username').value;
    const password = document.getElementById('password').value;

    if (!host || !username || !password) {
        alert("请先填写并测试服务器配置信息！");
        return;
    }

    logToSystem(`正在开始安装 ${software}... 这可能需要几分钟。`);
    try {
        const response = await fetch('/api/install', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host, username, password, software })
        });
        const data = await response.json();
        logToSystem(data.message, data.success ? 'success' : 'error');
        
        // 打印详细日志
        logCommandDetails(data);
        
        // 安装后自动刷新状态
        if (data.success) {
            refreshHostInfo();
        }
    } catch (error) {
        logToSystem(`安装错误: ${error}`, 'error');
    }
}

async function runDockerImage(image_name) {
    const host = document.getElementById('host').value;
    const username = document.getElementById('username').value;
    const password = document.getElementById('password').value;

    if (!host || !username || !password) {
        alert("请先填写并测试服务器配置信息！");
        return;
    }

    logToSystem(`正在尝试部署 Docker 镜像 ${image_name}...`);
    try {
        const response = await fetch('/api/docker-run', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host, username, password, image_name, mode: 'default' })
        });
        const data = await response.json();
        logToSystem(data.message, data.success ? 'success' : 'error');
        
        // 打印详细日志
        logCommandDetails(data);

        // 部署后自动刷新状态
        if (data.success) {
            refreshHostInfo();
        }
    } catch (error) {
        logToSystem(`部署错误: ${error}`, 'error');
    }
}

function switchDockerMode(mode) {
    const defaultList = document.getElementById('docker-default-list');
    const customInput = document.getElementById('docker-custom-input');
    const btnDefault = document.getElementById('btn-mode-default');
    const btnCustom = document.getElementById('btn-mode-custom');

    if (mode === 'custom') {
        defaultList.style.display = 'none';
        customInput.style.display = 'block';
        btnCustom.classList.add('active');
        btnDefault.classList.remove('active');
    } else {
        defaultList.style.display = 'block';
        customInput.style.display = 'none';
        btnDefault.classList.add('active');
        btnCustom.classList.remove('active');
    }
}

async function runCustomDockerImage() {
    const host = document.getElementById('host').value;
    const username = document.getElementById('username').value;
    const password = document.getElementById('password').value;
    const customImage = document.getElementById('custom-docker-image').value.trim();

    if (!host || !username || !password) {
        alert("请先填写服务器配置！");
        return;
    }
    if (!customImage) {
        alert("请输入镜像地址！");
        return;
    }

    logToSystem(`正在尝试部署自定义 Docker 镜像: ${customImage}...`);
    try {
        const response = await fetch('/api/docker-run', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host, username, password, custom_image: customImage, mode: 'custom' })
        });
        const data = await response.json();
        logToSystem(data.message, data.success ? 'success' : 'error');
        logCommandDetails(data);
        if (data.success) refreshHostInfo();
    } catch (error) {
        logToSystem(`部署错误: ${error}`, 'error');
    }
}

function sendCtrlC() {
    if (socket) {
        socket.emit('ssh_input', { data: '\x03' });
    }
}

async function uploadFile() {
    const fileInput = document.getElementById('upload-file');
    const pathInput = document.getElementById('upload-path');
    const host = document.getElementById('host').value;
    const username = document.getElementById('username').value;
    const password = document.getElementById('password').value;

    if (fileInput.files.length === 0) {
        alert("请选择要上传的文件！");
        return;
    }

    const formData = new FormData();
    formData.append('file', fileInput.files[0]);
    formData.append('remote_path', pathInput.value);
    formData.append('host', host);
    formData.append('username', username);
    formData.append('password', password);

    logToSystem(`正在上传文件 ${fileInput.files[0].name}...`);
    try {
        const response = await fetch('/api/upload', {
            method: 'POST',
            body: formData
        });
        const data = await response.json();
        logToSystem(data.message, data.success ? 'success' : 'error');
    } catch (error) {
        logToSystem(`上传失败: ${error}`, 'error');
    }
}

async function downloadFile() {
    const path = document.getElementById('download-path').value.trim();
    const host = document.getElementById('host').value;
    const username = document.getElementById('username').value;
    const password = document.getElementById('password').value;

    if (!path) {
        alert("请输入要下载的文件路径！");
        return;
    }

    logToSystem(`正在尝试下载文件: ${path}...`);
    try {
        const response = await fetch('/api/download', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host, username, password, remote_path: path })
        });
        
        if (response.ok) {
            const blob = await response.blob();
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = path.split('/').pop();
            document.body.appendChild(a);
            a.click();
            window.URL.revokeObjectURL(url);
            logToSystem(`文件下载成功`, 'success');
        } else {
            const data = await response.json();
            logToSystem(data.message, 'error');
        }
    } catch (error) {
        logToSystem(`下载失败: ${error}`, 'error');
    }
}
