import eventlet
eventlet.monkey_patch()
import eventlet.hubs
eventlet.hubs.use_hub('selects')

from flask import Flask, render_template, request, jsonify, send_file
import paramiko
import json
import os
import sys
import io
import threading
import time
try:
    import webview
    GUI_AVAILABLE = True
except ImportError:
    GUI_AVAILABLE = False
    import webbrowser
from flask_cors import CORS
from cryptography.fernet import Fernet
from flask_socketio import SocketIO, emit

def resource_path(relative_path):
    """ 获取资源的绝对路径，兼容 PyInstaller 打包后的路径 """
    if hasattr(sys, '_MEIPASS'):
        return os.path.join(sys._MEIPASS, relative_path)
    return os.path.join(os.path.abspath("."), relative_path)

app = Flask(__name__, 
            template_folder=resource_path('templates'),
            static_folder=resource_path('static'))
CORS(app)
socketio = SocketIO(app, cors_allowed_origins="*", async_mode='eventlet')

# 存储活跃的 SSH 频道
# session_id -> {client, shell, thread}
ssh_sessions = {}

def ssh_output_loop(sid, shell):
    """ 异步读取 SSH 输出并推送至前端 """
    try:
        while True:
            # 检查是否有数据可读
            if shell.recv_ready():
                # 读取尽可能多的数据，但不要超过 4096 字节，防止单次处理太久
                data = shell.recv(4096)
                if not data:
                    break
                # 发送给前端
                socketio.emit('ssh_output', {'data': data.decode('utf-8', errors='ignore')}, room=sid)
            else:
                # 没有数据时稍作休息，避免占用 CPU
                socketio.sleep(0.02)
                
            # 检查连接是否还存在
            if sid not in ssh_sessions:
                break
    except Exception as e:
        print(f"SSH Output Error for {sid}: {e}")
    finally:
        if sid in ssh_sessions:
            del ssh_sessions[sid]

@socketio.on('connect_ssh')
def handle_connect_ssh(data):
    sid = request.sid
    host = data.get('host')
    username = data.get('username')
    password = data.get('password')
    
    # 清理旧会话
    if sid in ssh_sessions:
        try:
            ssh_sessions[sid]['shell'].close()
            ssh_sessions[sid]['client'].close()
        except:
            pass
        del ssh_sessions[sid]

    try:
        client = paramiko.SSHClient()
        client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        client.connect(hostname=host, username=username, password=password, timeout=10)
        
        # 打开交互式 Shell (PTY)
        shell = client.invoke_shell(term='xterm', width=120, height=40)
        
        ssh_sessions[sid] = {
            'client': client,
            'shell': shell
        }
        
        # 启动输出监听线程
        socketio.start_background_task(ssh_output_loop, sid, shell)
        
        emit('ssh_connect_status', {'success': True, 'message': '实时 SSH 会话已建立'})
        
        # 初始环境设置：尝试加载别名
        shell.send("shopt -s expand_aliases; [ -f ~/.bashrc ] && . ~/.bashrc\n")
            
    except Exception as e:
        emit('ssh_connect_status', {'success': False, 'message': str(e)})

@socketio.on('ssh_input')
def handle_ssh_input(data):
    sid = request.sid
    input_data = data.get('data')
    if sid in ssh_sessions:
        shell = ssh_sessions[sid]['shell']
        # 透传原始数据，不再强制加换行符
        shell.send(input_data)

@socketio.on('resize_terminal')
def handle_resize_terminal(data):
    sid = request.sid
    cols = data.get('cols')
    rows = data.get('rows')
    if sid in ssh_sessions:
        shell = ssh_sessions[sid]['shell']
        try:
            shell.resize_pty(width=cols, height=rows)
        except Exception as e:
            print(f"Resize error: {e}")

@socketio.on('disconnect')
def handle_disconnect():
    sid = request.sid
    if sid in ssh_sessions:
        try:
            ssh_sessions[sid]['shell'].close()
            ssh_sessions[sid]['client'].close()
        except:
            pass
        del ssh_sessions[sid]

HOSTS_FILE = 'hosts.json'
KEY_FILE = 'master.key'

def get_key():
    if not os.path.exists(KEY_FILE):
        key = Fernet.generate_key()
        with open(KEY_FILE, 'wb') as f:
            f.write(key)
        return key
    with open(KEY_FILE, 'rb') as f:
        return f.read()

cipher_suite = Fernet(get_key())

def encrypt_password(password):
    return cipher_suite.encrypt(password.encode()).decode()

def decrypt_password(encrypted_password):
    try:
        return cipher_suite.decrypt(encrypted_password.encode()).decode()
    except:
        return ""

def load_saved_hosts():
    if os.path.exists(HOSTS_FILE):
        try:
            with open(HOSTS_FILE, 'r', encoding='utf-8') as f:
                hosts = json.load(f)
                # 对加载的主机进行解密 (仅在内存中)
                for h in hosts:
                    if 'password' in h:
                        h['password'] = decrypt_password(h['password'])
                return hosts
        except:
            return []
    return []

def save_hosts_to_file(hosts):
    # 保存前对密码进行加密
    encrypted_hosts = []
    for h in json.loads(json.dumps(hosts)): # 深拷贝
        if 'password' in h:
            h['password'] = encrypt_password(h['password'])
        encrypted_hosts.append(h)
        
    with open(HOSTS_FILE, 'w', encoding='utf-8') as f:
        json.dump(encrypted_hosts, f, ensure_ascii=False, indent=4)

# 软件列表，包含不同包管理器的安装命令
SOFTWARE_LIST = {
    "nginx": {
        "apt": "sudo apt-get update && sudo apt-get install -y nginx",
        "yum": "sudo yum install -y epel-release && sudo yum install -y nginx && sudo systemctl enable --now nginx",
        "dnf": "sudo dnf install -y epel-release && sudo dnf install -y nginx && sudo systemctl enable --now nginx"
    },
    "git": {
        "apt": "sudo apt-get update && sudo apt-get install -y git",
        "yum": "sudo yum install -y git",
        "dnf": "sudo dnf install -y git"
    },
    "python3": {
        "apt": "sudo apt-get update && sudo apt-get install -y python3",
        "yum": "sudo yum install -y python3",
        "dnf": "sudo dnf install -y python3"
    },
    "docker": {
        "apt": "curl -fsSL https://get.docker.com | bash -s -- --mirror Aliyun && sudo systemctl enable --now docker",
        "yum": "sudo yum install -y yum-utils && sudo yum-config-manager --add-repo http://mirrors.aliyun.com/docker-ce/linux/centos/docker-ce.repo && sudo yum install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin && sudo systemctl enable --now docker",
        "dnf": "sudo dnf install -y dnf-plugins-core && sudo dnf config-manager --add-repo http://mirrors.aliyun.com/docker-ce/linux/centos/docker-ce.repo && sudo dnf install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin && sudo systemctl enable --now docker"
    },
    "nodejs": {
        "apt": "curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs",
        "yum": "curl -fsSL https://rpm.nodesource.com/setup_20.x | sudo bash - && sudo yum install -y nodejs",
        "dnf": "curl -fsSL https://rpm.nodesource.com/setup_20.x | sudo bash - && sudo dnf install -y nodejs"
    }
}

# 常用 Docker 镜像及其运行配置
# key: 软件名, value: (默认命令, 国内镜像源前缀)
DOCKER_IMAGE_LIST = {
    "nginx": "sudo docker run -d --name nginx-server -p 8080:80 nginx",
    "redis": "sudo docker run -d --name redis-server -p 6379:6379 redis",
    "mysql": "sudo docker run -d --name mysql-server -e MYSQL_ROOT_PASSWORD=password -p 3306:3306 mysql:latest",
    "postgres": "sudo docker run -d --name postgres-server -e POSTGRES_PASSWORD=password -p 5432:5432 postgres",
    "rabbitmq": "sudo docker run -d --name rabbitmq-server -p 5672:5672 -p 15672:15672 rabbitmq:3-management",
    "mongodb": "sudo docker run -d --name mongodb-server -p 27017:27017 mongo"
}

# 国内镜像加速前缀
MIRROR_PREFIX = "m.daocloud.io/docker.io/library/"

def execute_ssh_command(host, username, password, command, use_shell=False):
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        client.connect(hostname=host, username=username, password=password, timeout=10)
        
        if use_shell:
            # 包装命令以支持别名 (ll等) 和环境变量
            # shopt -s expand_aliases 允许在非交互模式下扩展别名
            # . ~/.bashrc 尝试加载用户的别名定义
            wrapped_command = f"bash -c 'shopt -s expand_aliases; [ -f ~/.bashrc ] && . ~/.bashrc; {command}'"
            stdin, stdout, stderr = client.exec_command(wrapped_command, get_pty=True)
            # PTY 模式下 stderr 会合并到 stdout
            output = stdout.read().decode('utf-8', errors='ignore')
            error = ""
            exit_status = stdout.channel.recv_exit_status()
        else:
            stdin, stdout, stderr = client.exec_command(command)
            exit_status = stdout.channel.recv_exit_status()
            output = stdout.read().decode('utf-8', errors='ignore')
            error = stderr.read().decode('utf-8', errors='ignore')
            
        client.close()
        return exit_status, output, error
    except Exception as e:
        return -1, "", str(e)

def detect_package_manager(host, username, password):
    # 通过多种方式检测系统中的包管理器来识别系统类型
    # 1. 检查特定的可执行文件
    # 2. 检查 /etc/os-release (如果需要更细粒度识别)
    check_commands = {
        "dnf": "which dnf",
        "yum": "which yum",
        "apt": "which apt-get"
    }
    
    # 按优先级检查 (dnf > yum > apt)
    for pm, cmd in check_commands.items():
        status, _, _ = execute_ssh_command(host, username, password, cmd)
        if status == 0:
            return pm
    return None

def get_remote_host_info(host, username, password):
    # 定义要执行的一系列监控命令
    commands = {
        "os": "cat /etc/os-release | grep PRETTY_NAME | cut -d'\"' -f2",
        "hostname": "hostname",
        "uptime": "uptime -p",
        "cpu_load": "top -bn1 | grep \"Cpu(s)\" | sed \"s/.*, *\\([0-9.]*\\)%* id.*/\\1/\" | awk '{print 100 - $1}'",
        "memory": "free -m | grep Mem | awk '{print $3\"/\"$2\"MB\"}'",
        "disk": "df -h / | tail -1 | awk '{print $3\"/\"$2\" (\"$5\")\"}'",
        "kernel": "uname -r",
        "processes": "ps aux --sort=-%cpu | head -n 51 | awk '{print $1\"|\"$2\"|\"$3\"|\"$4\"|\"$11}'",
        "docker_containers": "sudo docker ps -a --format \"{{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}|{{.Ports}}\" 2>/dev/null || echo 'Docker not running'"
    }
    
    results = {}
    for key, cmd in commands.items():
        status, output, error = execute_ssh_command(host, username, password, cmd)
        if status == 0:
            if key == "processes":
                # 解析进程列表
                lines = output.strip().split('\n')
                proc_list = []
                for line in lines[1:]: # 跳过标题
                    parts = line.split('|')
                    if len(parts) >= 5:
                        proc_list.append({
                            "user": parts[0],
                            "pid": parts[1],
                            "cpu": parts[2],
                            "mem": parts[3],
                            "command": parts[4]
                        })
                results[key] = proc_list
            elif key == "docker_containers":
                # 解析 Docker 容器列表
                if "Docker not running" in output or not output.strip():
                    results[key] = []
                else:
                    lines = output.strip().split('\n')
                    container_list = []
                    for line in lines:
                        parts = line.split('|')
                        if len(parts) >= 5:
                            container_list.append({
                                "id": parts[0],
                                "name": parts[1],
                                "image": parts[2],
                                "status": parts[3],
                                "ports": parts[4]
                            })
                    results[key] = container_list
            else:
                results[key] = output.strip()
        else:
            if key == "docker_containers":
                results[key] = []
            else:
                results[key] = f"获取失败: {error}"
            
    # 检测软件安装状态
    software_status = {}
    for sw in SOFTWARE_LIST.keys():
        # 使用 which 命令检测二进制文件是否存在
        status, _, _ = execute_ssh_command(host, username, password, f"which {sw}")
        software_status[sw] = (status == 0)
    results['software_status'] = software_status
    
    # 检测 Docker 容器运行状态
    docker_status = {}
    # 先检查 docker 是否安装
    d_status, _, _ = execute_ssh_command(host, username, password, "docker --version")
    if d_status == 0:
        for img in DOCKER_IMAGE_LIST.keys():
            # 检查是否有同名的容器正在运行或存在
            status, output, _ = execute_ssh_command(host, username, password, f"sudo docker ps -a --filter \"name={img}-server\" --format \"{{{{.Status}}}}\"")
            docker_status[img] = output.strip() if output.strip() else "未创建"
    else:
        for img in DOCKER_IMAGE_LIST.keys():
            docker_status[img] = "未安装 Docker"
    results['docker_status'] = docker_status
            
    return results

@app.route('/')
def index():
    return render_template('index.html', 
                         software_list=SOFTWARE_LIST.keys(), 
                         docker_image_list=DOCKER_IMAGE_LIST.keys())

@app.route('/api/hosts', methods=['GET'])
def get_hosts():
    return jsonify(load_saved_hosts())

@app.route('/api/hosts', methods=['POST'])
def save_host():
    data = request.json
    new_host = {
        "host": data.get("host"),
        "username": data.get("username"),
        "password": data.get("password"),
        "name": data.get("name", data.get("host"))
    }
    
    hosts = load_saved_hosts()
    # 避免重复保存相同的主机+用户名
    hosts = [h for h in hosts if not (h['host'] == new_host['host'] and h['username'] == new_host['username'])]
    hosts.append(new_host)
    save_hosts_to_file(hosts)
    return jsonify({"success": True, "message": "主机已保存"})

@app.route('/api/hosts/delete', methods=['POST'])
def delete_host():
    data = request.json
    host_to_del = data.get("host")
    user_to_del = data.get("username")
    
    hosts = load_saved_hosts()
    hosts = [h for h in hosts if not (h['host'] == host_to_del and h['username'] == user_to_del)]
    save_hosts_to_file(hosts)
    return jsonify({"success": True, "message": "主机已删除"})

@app.route('/api/connect', methods=['POST'])
def connect_test():
    data = request.json
    host = data.get('host')
    username = data.get('username')
    password = data.get('password')
    
    status, output, error = execute_ssh_command(host, username, password, "whoami")
    if status == 0:
        info = get_remote_host_info(host, username, password)
        return jsonify({"success": True, "message": f"连接成功，当前用户: {output.strip()}", "host_info": info})
    else:
        return jsonify({"success": False, "message": f"连接失败: {error}"})

@app.route('/api/host-info', methods=['POST'])
def host_info():
    data = request.json
    host = data.get('host')
    username = data.get('username')
    password = data.get('password')
    
    info = get_remote_host_info(host, username, password)
    return jsonify({"success": True, "host_info": info})

@app.route('/api/install', methods=['POST'])
def install_software():
    data = request.json
    host = data.get('host')
    username = data.get('username')
    password = data.get('password')
    software = data.get('software')
    
    if software not in SOFTWARE_LIST:
        return jsonify({"success": False, "message": "不支持的软件"})
    
    # 自动识别远程系统的包管理器
    pm = detect_package_manager(host, username, password)
    if not pm:
        return jsonify({"success": False, "message": "无法识别目标系统的包管理器 (支持 apt, yum, dnf)"})
    
    # 获取对应的安装命令
    command = SOFTWARE_LIST[software].get(pm)
    if not command:
        return jsonify({"success": False, "message": f"该软件在 {pm} 系统下暂不支持安装"})
    
    status, output, error = execute_ssh_command(host, username, password, command)
    
    if status == 0:
        return jsonify({"success": True, "message": f"在 {pm} 系统上 {software} 安装成功", "output": output, "error": error})
    else:
        return jsonify({"success": False, "message": f"在 {pm} 系统上 {software} 安装失败", "output": output, "error": error})

@app.route('/api/docker-run', methods=['POST'])
def docker_run():
    data = request.json
    host = data.get('host')
    username = data.get('username')
    password = data.get('password')
    image_name = data.get('image_name')
    custom_image = data.get('custom_image') # 新增：自定义镜像地址
    mode = data.get('mode', 'default') # 新增：部署模式 (default/custom)
    
    # 检查目标主机是否安装了 docker
    status, _, _ = execute_ssh_command(host, username, password, "docker --version")
    if status != 0:
        return jsonify({"success": False, "message": "目标主机未安装 Docker，请先安装 Docker！"})

    if mode == 'custom':
        if not custom_image:
            return jsonify({"success": False, "message": "请输入自定义镜像地址"})
        # 提取镜像名称作为容器名 (简单处理：取最后一段并去掉非法字符)
        container_name = custom_image.split('/')[-1].split(':')[0].replace('.', '-') + "-custom"
        command = f"sudo docker run -d --name {container_name} {custom_image}"
        image_to_check = custom_image
    else:
        if image_name not in DOCKER_IMAGE_LIST:
            return jsonify({"success": False, "message": "不支持的 Docker 镜像"})
        command = DOCKER_IMAGE_LIST[image_name]
        container_name = f"{image_name}-server"
        image_to_check = image_name

    # 尝试运行命令
    status, output, error = execute_ssh_command(host, username, password, command)
    
    # 如果是默认模式失败，尝试国内镜像加速
    if mode == 'default' and status != 0:
        pull_errors = ["manifest for", "not found", "pull", "timeout", "Connection reset", "error pulling"]
        is_pull_error = any(e.lower() in error.lower() or e.lower() in output.lower() for e in pull_errors)
        
        if is_pull_error:
            mirror_image = f"{MIRROR_PREFIX}{image_name}"
            if ":" in image_name:
                base_img, tag = image_name.split(":")
                mirror_image = f"m.daocloud.io/docker.io/library/{base_img}:{tag}"
            
            mirror_command = command.rsplit(f" {image_name}", 1)
            mirror_command = f" {mirror_image}".join(mirror_command)
            
            # 清理残留
            execute_ssh_command(host, username, password, f"sudo docker rm -f {container_name}")
            
            status, output, error = execute_ssh_command(host, username, password, mirror_command)
            if status == 0:
                return jsonify({
                    "success": True, 
                    "message": f"官方源拉取失败，已自动通过国内镜像源部署成功", 
                    "output": output, 
                    "error": error
                })
    
    if status == 0:
        return jsonify({"success": True, "message": f"Docker 容器部署成功", "output": output, "error": error})
    else:
        return jsonify({"success": False, "message": f"Docker 容器部署失败", "output": output, "error": error})

@app.route('/api/terminal', methods=['POST'])
def terminal_cmd():
    data = request.json
    host = data.get('host')
    username = data.get('username')
    password = data.get('password')
    command = data.get('command')
    
    if not command:
        return jsonify({"success": False, "message": "请输入命令"})
        
    # 终端命令启用 use_shell=True 以支持别名和 PTY
    status, output, error = execute_ssh_command(host, username, password, command, use_shell=True)
    return jsonify({"success": status == 0, "output": output, "error": error})

@app.route('/api/upload', methods=['POST'])
def upload_file():
    host = request.form.get('host')
    username = request.form.get('username')
    password = request.form.get('password')
    remote_path = request.form.get('remote_path')
    
    if 'file' not in request.files:
        return jsonify({"success": False, "message": "没有文件被上传"})
    
    file = request.files['file']
    
    # 逻辑优化：如果 remote_path 是目录，则自动拼接文件名
    if not remote_path:
        remote_path = f"/tmp/{file.filename}"
    elif remote_path.endswith('/'):
        remote_path = remote_path + file.filename
    
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        client.connect(hostname=host, username=username, password=password, timeout=10)
        sftp = client.open_sftp()
        
        # 进一步检查：如果 remote_path 对应的路径在远程确实是一个目录
        try:
            attr = sftp.stat(remote_path)
            import stat
            if stat.S_ISDIR(attr.st_mode):
                remote_path = os.path.join(remote_path, file.filename).replace('\\', '/')
        except IOError:
            # 路径不存在，说明是一个新的文件路径，正常执行
            pass

        # 将文件对象直接通过 SFTP 传输
        sftp.putfo(file.stream, remote_path)
        sftp.close()
        client.close()
        return jsonify({"success": True, "message": f"文件成功上传至: {remote_path}"})
    except Exception as e:
        return jsonify({"success": False, "message": f"上传失败: {str(e)}"})

@app.route('/api/download', methods=['POST'])
def download_file():
    data = request.json
    host = data.get('host')
    username = data.get('username')
    password = data.get('password')
    remote_path = data.get('remote_path')
    
    if not remote_path:
        return jsonify({"success": False, "message": "请输入远程文件路径"})
        
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        client.connect(hostname=host, username=username, password=password, timeout=10)
        sftp = client.open_sftp()
        
        # 将远程文件读入内存
        file_io = io.BytesIO()
        sftp.getfo(remote_path, file_io)
        file_io.seek(0)
        
        filename = os.path.basename(remote_path)
        sftp.close()
        client.close()
        
        return send_file(
            file_io,
            as_attachment=True,
            download_name=filename
        )
    except Exception as e:
        return jsonify({"success": False, "message": f"下载失败: {str(e)}"})

def start_flask():
    """ 在独立线程中启动 Flask 服务 """
    socketio.run(app, host='127.0.0.1', port=5000, debug=False, use_reloader=False)

@app.route('/api/batch/hosts-status', methods=['POST'])
def batch_hosts_status():
    """ 批量获取所有已保存主机的状态 (CPU/内存/磁盘) """
    hosts = load_saved_hosts()
    results = []
    
    def fetch_host_status(h):
        try:
            # 基础信息获取
            commands = {
                "uptime": "uptime -p",
                "cpu_load": "top -bn1 | grep \"Cpu(s)\" | sed \"s/.*, *\\([0-9.]*\\)%* id.*/\\1/\" | awk '{print 100 - $1}'",
                "memory": "free -m | grep Mem | awk '{print $3\"/\"$2\"MB\"}'",
                "disk": "df -h / | tail -1 | awk '{print $3\"/\"$2\" (\"$5\")\"}'",
                "os": "cat /etc/os-release | grep PRETTY_NAME | cut -d'\"' -f2"
            }
            
            host_info = {"name": h.get("name"), "host": h.get("host"), "username": h.get("username"), "online": False}
            
            # 尝试连接并执行
            client = paramiko.SSHClient()
            client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
            client.connect(hostname=h['host'], username=h['username'], password=h['password'], timeout=5)
            
            for key, cmd in commands.items():
                _, stdout, _ = client.exec_command(cmd)
                host_info[key] = stdout.read().decode('utf-8', errors='ignore').strip()
            
            host_info["online"] = True
            client.close()
            return host_info
        except Exception as e:
            return {"name": h.get("name"), "host": h.get("host"), "username": h.get("username"), "online": False, "error": str(e)}

    # 使用线程池并发获取状态，提高效率
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=10) as executor:
        results = list(executor.map(fetch_host_status, hosts))
        
    return jsonify(results)

@app.route('/api/batch/install', methods=['POST'])
def batch_install():
    """ 批量分发安装任务 """
    data = request.json
    selected_hosts = data.get('hosts', []) # 包含 {host, username} 的列表
    task_type = data.get('type') # 'sw' 或 'docker'
    task_name = data.get('name')
    mode = data.get('mode', 'default') # 新增：'default' 或 'custom'
    
    all_saved_hosts = load_saved_hosts()
    target_hosts = []
    for sh in selected_hosts:
        for h in all_saved_hosts:
            if h['host'] == sh['host'] and h['username'] == sh['username']:
                target_hosts.append(h)
                break
                
    if not target_hosts:
        return jsonify({"success": False, "message": "未找到有效的目标主机"})

    # 任务分发逻辑
    def run_task(h):
        host_label = f"{h.get('name', h['host'])} ({h['username']}@{h['host']})"
        try:
            if task_type == 'sw':
                # 复用 install_software 的逻辑
                pm = detect_package_manager(h['host'], h['username'], h['password'])
                if not pm: return {"host": host_label, "success": False, "message": "无法识别包管理器"}
                command = SOFTWARE_LIST[task_name].get(pm)
                status, output, error = execute_ssh_command(h['host'], h['username'], h['password'], command)
            else:
                # 复用 docker_run 的逻辑
                status, _, _ = execute_ssh_command(h['host'], h['username'], h['password'], "docker --version")
                if status != 0: return {"host": host_label, "success": False, "message": "未安装 Docker"}
                
                if mode == 'custom':
                    container_name = task_name.split('/')[-1].split(':')[0].replace('.', '-') + "-custom"
                    command = f"sudo docker run -d --name {container_name} {task_name}"
                else:
                    if task_name not in DOCKER_IMAGE_LIST:
                        return {"host": host_label, "success": False, "message": f"不支持的预设镜像: {task_name}"}
                    command = DOCKER_IMAGE_LIST[task_name]
                
                status, output, error = execute_ssh_command(h['host'], h['username'], h['password'], command)
            
            return {
                "host": host_label, 
                "success": status == 0, 
                "message": "执行成功" if status == 0 else f"执行失败: {error}",
                "output": output
            }
        except Exception as e:
            return {"host": host_label, "success": False, "message": str(e)}

    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=5) as executor:
        results = list(executor.map(run_task, target_hosts))
        
    return jsonify({"success": True, "results": results})

def open_browser():
    """ 延迟打开浏览器，确保 Flask 已启动 """
    time.sleep(1.5)
    webbrowser.open("http://127.0.0.1:5000")

if __name__ == '__main__':
    if GUI_AVAILABLE:
        # 启动 Flask 线程
        flask_thread = threading.Thread(target=start_flask)
        flask_thread.daemon = True
        flask_thread.start()
        
        # 等待服务启动
        time.sleep(1)
        
        # 创建原生窗口
        window = webview.create_window(
            'Coffee Manager - 远程服务器管理客户端', 
            'http://127.0.0.1:5000',
            width=1400,
            height=900,
            min_size=(1024, 768)
        )
        # 启动 webview 循环
        webview.start()
    else:
        # 如果没有安装 webview，回退到浏览器模式
        print("未检测到 webview 模块，正在以浏览器模式启动...")
        threading.Thread(target=open_browser, daemon=True).start()
        socketio.run(app, host='0.0.0.0', port=5000, debug=False)
