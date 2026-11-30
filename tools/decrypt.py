"""Decrypt an Talawolk file into a plain SQLite database.

Usage:  python decrypt.py MyJournal.talawolk output.sqlite
Needs:  pip install cryptography
"""
import getpass, gzip, struct, sys, unicodedata
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from cryptography.exceptions import InvalidTag

def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    data = open(sys.argv[1], 'rb').read()
    if data[:8] != b'TALAWOLK':
        sys.exit('Not an Talawolk file.')
    iterations = struct.unpack('>I', data[8:12])[0]
    salt, iv, header = data[12:28], data[28:40], data[:40]
    password = unicodedata.normalize('NFC', getpass.getpass('Password: '))
    key = PBKDF2HMAC(hashes.SHA256(), 32, salt, iterations).derive(password.encode())
    try:
        plain = AESGCM(key).decrypt(iv, data[40:], header)
    except InvalidTag:
        sys.exit('Wrong password, or the file is damaged.')
    if plain[:2] == b'\x1f\x8b':  # compressed (all files saved by current versions)
        plain = gzip.decompress(plain)
    open(sys.argv[2], 'wb').write(plain)
    print(f'Wrote {sys.argv[2]} (unencrypted; delete it when you are done).')

if __name__ == '__main__':
    main()
