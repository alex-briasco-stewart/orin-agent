#!/usr/bin/python3
"""Publish a fixed host health report for the Telegram agent."""

import json
import os
import subprocess
import tempfile
from contextlib import closing
from datetime import datetime, timezone
from http.client import HTTPConnection, HTTPException
from pathlib import Path


SYSTEMD_UNITS = {
    'Orin agent': 'orin-agent.service',
    'Agent key service': 'orin-agent-key.service',
    'Docker': 'docker.service',
    'SSH': 'ssh.service',
    'NetworkManager': 'NetworkManager.service',
    'Tailscale': 'tailscaled.service',
}

HTTP_SERVICES = {
    'Home Assistant': ('127.0.0.1', 8123, '/'),
}

REPORT_DIR = Path('/run/orin-agent-status')
MAX_REPORT_BYTES = 3500


def capture(*argv):
    try:
        return subprocess.run(
            argv, capture_output=True, text=True, errors='replace', timeout=2,
            env={'LC_ALL': 'C'},
        ).stdout
    except (OSError, subprocess.TimeoutExpired):
        return ''


def ip_data(*args):
    try:
        return json.loads(capture('/usr/sbin/ip', '-j', *args))
    except ValueError:
        return None


def gib(size):
    return f'{size / (1024 ** 3):.1f} GiB'


def machine():
    minutes = int(float(Path('/proc/uptime').read_text().split()[0])) // 60
    days, minutes = divmod(minutes, 1440)
    hours, minutes = divmod(minutes, 60)
    memory = {}
    for line in Path('/proc/meminfo').read_text().splitlines():
        key, value = line.split(':', 1)
        if key in ('MemTotal', 'MemAvailable'):
            memory[key] = int(value.split()[0]) * 1024
    total = memory['MemTotal']
    available = memory['MemAvailable']
    load = ' / '.join(f'{value:.2f}' for value in os.getloadavg())
    return [
        f'Uptime: {days}d {hours}h {minutes}m',
        f'RAM: {gib(total - available)} used of {gib(total)} ({gib(available)} available)',
        f'Load (1 / 5 / 15 min): {load}',
    ]


def disks():
    output = capture('/usr/bin/df', '--local', '-B1', '--output=source,size,avail,pcent,target')
    lines = []
    for row in output.splitlines()[1:]:
        columns = row.split(maxsplit=4)
        if len(columns) != 5:
            continue
        source, total, free, used, mount = columns
        if (source.startswith('/dev/') or mount == '/') and total.isdigit() and free.isdigit():
            lines.append(f'{mount} ({source}): {used} used, {gib(int(free))} free of {gib(int(total))}')
    return lines or ['Local disk usage unavailable']


def network():
    interfaces = ip_data('address', 'show')
    if interfaces is None:
        return ['Host network details unavailable']
    lines = []
    for interface in interfaces:
        if 'LOOPBACK' in interface['flags']:
            continue
        addresses = [f"{addr['local']}/{addr['prefixlen']}" for addr in interface.get('addr_info', [])
                     if addr.get('scope') == 'global' and 'local' in addr]
        state = interface['operstate'].lower()
        lines.append(f"{interface['ifname']} ({state}): {', '.join(addresses) or 'no global-scope IP'}")
    for family in ('4', '6'):
        routes = ip_data(f'-{family}', 'route', 'show', 'default')
        devices = sorted({route['dev'] for route in routes or [] if 'dev' in route})
        value = 'unavailable' if routes is None else ', '.join(devices) or 'none'
        lines.insert(0 if family == '4' else 1, f'Default IPv{family} route: {value}')
    return lines


def service_states():
    output = capture('/usr/bin/systemctl', '--no-pager', 'show',
                     '--property=Id,LoadState,ActiveState,SubState', *SYSTEMD_UNITS.values())
    states = {}
    for block in output.strip().split('\n\n'):
        fields = dict(line.split('=', 1) for line in block.splitlines() if '=' in line)
        if 'Id' in fields:
            state = fields.get('ActiveState', 'unknown')
            substate = fields.get('SubState', state)
            if fields.get('LoadState') == 'not-found':
                states[fields['Id']] = 'unit not found'
            else:
                states[fields['Id']] = state if state == substate else f'{state} ({substate})'
    lines = [f'{name}: {states.get(unit, "status unavailable")}' for name, unit in SYSTEMD_UNITS.items()]
    for name, (host, port, path) in HTTP_SERVICES.items():
        try:
            with closing(HTTPConnection(host, port, timeout=2)) as connection:
                connection.request('GET', path)
                code = connection.getresponse().status
                state = f'HTTP {code}'
        except (OSError, HTTPException):
            state = 'HTTP endpoint unreachable'
        lines.append(f'{name}: {state}')
    return lines


def section(title, lines):
    # Keep large interface or mount lists from crowding out the other sections.
    text = '\n'.join(''.join(char for char in line if char.isprintable()) for line in lines)
    encoded = text.encode()
    if len(encoded) > 1000:
        text = encoded[:997].decode(errors='ignore') + '…'
    return f'{title}\n{text}'


def publish(directory):
    timestamp = datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M:%S UTC')
    report = '\n\n'.join([
        f'Orin status · {timestamp}\n' + '\n'.join(machine()),
        section('Disks', disks()),
        section('Network', network()),
        section('Services', service_states()),
    ]) + '\n'
    data = report.encode()
    if len(data) > MAX_REPORT_BYTES:
        raise ValueError('Status report exceeded its size limit')
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as output:
        temporary = Path(output.name)
        try:
            output.write(data)
            output.flush()
            temporary.replace(directory / 'report.txt')
        finally:
            temporary.unlink(missing_ok=True)


if __name__ == '__main__':
    publish(REPORT_DIR)
