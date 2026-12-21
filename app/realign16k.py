#!/usr/bin/env python3
"""把 APK 内未压缩 .so 的数据偏移重排到 16KB 边界（Android 15+ 16KB 页设备要求）。

AGP 8.2 自带 zipalign 只做 4KB 对齐；sherpa-onnx 的 .so 段对齐本身已是 16KB，
缺的只是 zip 条目偏移。用法: realign16k.py <in.apk> <out-unsigned.apk>
输出去掉旧签名，之后需用 apksigner 重签（build.sh 已串好）。
"""
import struct, sys, binascii
src, dst = sys.argv[1], sys.argv[2]
data = open(src,'rb').read()
# parse local file headers sequentially until central directory
entries=[]; pos=0
while data[pos:pos+4]==b'PK\x03\x04':
    (ver,flags,method,mtime,mdate,crc,csize,usize,nlen,elen)=struct.unpack_from('<HHHHHIIIHH',data,pos+4)
    name=data[pos+30:pos+30+nlen]
    extra=data[pos+30+nlen:pos+30+nlen+elen]
    start=pos+30+nlen+elen
    # data descriptor flag bit3: sizes in header may be 0 -> use central dir instead
    entries.append(dict(name=name,flags=flags,method=method,mtime=mtime,mdate=mdate,crc=crc,csize=csize,usize=usize,extra=extra,start=start,ver=ver))
    pos=start+csize
    if flags & 0x08:
        # descriptor: optional signature + crc/csize/usize
        if data[pos:pos+4]==b'PK\x07\x08': pos+=4
        pos+=12
print('entries',len(entries),'cd at',pos)
out=bytearray(); central=[]
for e in entries:
    name=e['name'].decode()
    if name.startswith('META-INF/') and name.upper().endswith(('.SF','.RSA','.DSA','.EC')):
        continue
    if name=='META-INF/MANIFEST.MF':
        continue
    offset=len(out)
    extra=b''
    if name.endswith('.so') and e['method']==0:
        # pad extra field so data start % 16384 == 0
        base=offset+30+len(e['name'])
        pad=(-base)%16384
        if pad<4 and pad!=0: pad+=16384
        if pad:
            extra=struct.pack('<HH',0xFFFF,pad-4)+b'\x00'*(pad-4)
    flags=e['flags'] & ~0x08
    header=struct.pack('<IHHHHHIIIHH',0x04034b50,20,flags,e['method'],e['mtime'],e['mdate'],e['crc'],e['csize'],e['usize'],len(e['name']),len(extra))
    out+=header+e['name']+extra
    out+=data[e['start']:e['start']+e['csize']]
    central.append((e,offset,flags))
cd_start=len(out)
for e,offset,flags in central:
    out+=struct.pack('<IHHHHHHIIIHHHHHII',0x02014b50,20,20,flags,e['method'],e['mtime'],e['mdate'],e['crc'],e['csize'],e['usize'],len(e['name']),0,0,0,0,0,offset)
    out+=e['name']
out+=struct.pack('<IHHHHIIH',0x06054b50,0,0,len(central),len(central),len(out)-cd_start,cd_start,0)
open(dst,'wb').write(out)
print('wrote',dst,len(out))
