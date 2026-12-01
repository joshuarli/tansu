import hashlib
import sys
from pathlib import Path

if __name__ == "__main__":
    print(hashlib.sha3_256(Path(sys.argv[1]).read_bytes()).hexdigest())
