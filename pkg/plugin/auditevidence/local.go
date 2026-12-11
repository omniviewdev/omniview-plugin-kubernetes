package auditevidence

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"strconv"

	audit "github.com/omniviewdev/plugin-sdk/pkg/audit/v1"
)

type fileStamp struct {
	dev, inode, owner  uint64
	parentDev, parentInode uint64
	size, mtime, ctime int64
	permissions        uint32
}

func fileID(device, inode uint64) string {
	return strconv.FormatUint(device, 10) + ":" + strconv.FormatUint(inode, 10)
}

func (s fileStamp) identity() string { return fileID(s.dev, s.inode) }
func (s fileStamp) parentID() string { return fileID(s.parentDev, s.parentInode) }

func (s fileStamp) credentialID() string {
	return s.identity() + ":" + strconv.FormatInt(s.size, 10) + ":" +
		strconv.FormatInt(s.mtime, 10) + ":" + strconv.FormatInt(s.ctime, 10)
}

func currentCredential(path string) (fileStamp, error) {
	file, stamp, err := openCredential(path)
	if err == nil {
		_ = file.Close()
	}
	return stamp, err
}

func checkCredential(cfg profile) error {
	current, err := currentCredential(cfg.credentialPath)
	if err != nil {
		return err
	}
	if current.credentialID() != cfg.credentialID {
		return audit.ErrResetRequired
	}
	return nil
}

const maxCredentialBytes = 64 << 10

func openCredential(path string) (*os.File, fileStamp, error) {
	file, stamp, err := openLocalFile(filepath.Dir(path), filepath.Base(path), "")
	if err != nil {
		return nil, fileStamp{}, err
	}
	if stamp.permissions&0o077 != 0 || stamp.owner != uint64(os.Geteuid()) {
		_ = file.Close()
		return nil, fileStamp{}, audit.ErrForbidden
	}
	if stamp.size == 0 || stamp.size > maxCredentialBytes {
		_ = file.Close()
		return nil, fileStamp{}, audit.ErrUnavailable
	}
	return file, stamp, nil
}

func probeKind(cfg *profile) error {
	file, initial, err := openLocalFile(cfg.directory, cfg.filename, "")
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	cfg.dirID, cfg.fileID = initial.parentID(), initial.identity()
	return checkKind(*cfg, initial)
}

func captureKind(ctx context.Context, cfg profile, capture *collector) error {
	file, initial, err := openLocalFile(cfg.directory, cfg.filename, cfg.dirID)
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	if initial.identity() != cfg.fileID {
		return audit.ErrResetRequired
	}
	start := max(0, initial.size-maxScanBytes)
	if err := capture.scan(ctx, io.NewSectionReader(file, start, initial.size-start), start > 0); err != nil {
		return err
	}
	return checkKind(cfg, initial)
}

func checkKind(cfg profile, initial fileStamp) error {
	// Reopen by the same grant. A replacement or revoked path cannot keep
	// serving old data through its previously opened descriptor.
	current, now, err := openLocalFile(cfg.directory, cfg.filename, cfg.dirID)
	if err != nil {
		return err
	}
	_ = current.Close()
	if initial.dev != now.dev || initial.inode != now.inode || initial.owner != now.owner ||
		initial.permissions != now.permissions || now.size < initial.size ||
		(now.size == initial.size && (now.mtime != initial.mtime || now.ctime != initial.ctime)) {
		return audit.ErrResetRequired
	}
	return nil
}
