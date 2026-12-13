use super::protocol::{MAX_LAUNCH_BYTES, launch_url};
use std::{fs::File, io::Read as _, path::Path};

pub(super) fn consume(path: &Path) -> Result<String, ()> {
    let mut file = open_private(path)?;
    let mut bytes = Vec::new();
    file.by_ref()
        .take(MAX_LAUNCH_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    let url = launch_url(&bytes)?.to_owned();
    #[cfg(unix)]
    remove_same_file(path, &file)?;
    // Windows opens with delete-on-close and denies replacement while reading.
    drop(file);
    if !matches!(std::fs::symlink_metadata(path), Err(error) if error.kind() == std::io::ErrorKind::NotFound) {
        return Err(());
    }
    Ok(url)
}

#[cfg(unix)]
fn open_private(path: &Path) -> Result<File, ()> {
    use std::os::unix::fs::{MetadataExt as _, OpenOptionsExt as _};

    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(path)
        .map_err(|_| ())?;
    let metadata = file.metadata().map_err(|_| ())?;
    if !metadata.is_file()
        || metadata.len() > MAX_LAUNCH_BYTES
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o7777 != 0o600
        || metadata.nlink() != 1
    {
        return Err(());
    }
    Ok(file)
}

#[cfg(unix)]
fn remove_same_file(path: &Path, file: &File) -> Result<(), ()> {
    use std::os::unix::fs::MetadataExt as _;

    let opened = file.metadata().map_err(|_| ())?;
    let named = std::fs::symlink_metadata(path).map_err(|_| ())?;
    if !named.is_file() || opened.dev() != named.dev() || opened.ino() != named.ino() || named.nlink() != 1 {
        return Err(());
    }
    std::fs::remove_file(path).map_err(|_| ())
}

#[cfg(windows)]
fn open_private(path: &Path) -> Result<File, ()> {
    use std::os::windows::fs::OpenOptionsExt as _;
    use windows_sys::Win32::{
        Foundation::GENERIC_READ,
        Storage::FileSystem::{
            DELETE, FILE_FLAG_DELETE_ON_CLOSE, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, READ_CONTROL,
        },
    };

    let file = std::fs::OpenOptions::new()
        .access_mode(GENERIC_READ | READ_CONTROL | DELETE)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_DELETE_ON_CLOSE)
        .open(path)
        .map_err(|_| ())?;
    validate_windows_file(&file)?;
    Ok(file)
}

#[cfg(windows)]
fn validate_windows_file(file: &File) -> Result<(), ()> {
    use std::{ffi::c_void, os::windows::io::AsRawHandle as _, ptr};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::{
            ACCESS_ALLOWED_ACE, ACL,
            Authorization::{ConvertStringSidToSidW, GetSecurityInfo, SE_FILE_OBJECT},
            DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetSecurityDescriptorControl, IsValidSid,
            OWNER_SECURITY_INFORMATION, SE_DACL_PROTECTED,
        },
        Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, FILE_ALL_ACCESS, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
            FILE_TYPE_DISK, GetFileInformationByHandle, GetFileType,
        },
    };

    struct Allocation(*mut c_void);
    impl Drop for Allocation {
        fn drop(&mut self) {
            unsafe { LocalFree(self.0) };
        }
    }

    let handle = file.as_raw_handle();
    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(handle, &mut information) } == 0
        || information.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
        || unsafe { GetFileType(handle) } != FILE_TYPE_DISK
        || information.nNumberOfLinks != 1
        || information.nFileSizeHigh != 0
        || u64::from(information.nFileSizeLow) > MAX_LAUNCH_BYTES
    {
        return Err(());
    }
    let sid = crate::core::owner_identity::current_user_sid().map_err(|_| ())?;
    let sid_text: Vec<u16> = sid.encode_utf16().chain([0]).collect();
    let mut expected = ptr::null_mut();
    if unsafe { ConvertStringSidToSidW(sid_text.as_ptr(), &mut expected) } == 0 {
        return Err(());
    }
    let expected = Allocation(expected);
    let mut owner = ptr::null_mut();
    let mut dacl: *mut ACL = ptr::null_mut();
    let mut descriptor = ptr::null_mut();
    let status = unsafe {
        GetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            ptr::null_mut(),
            &mut dacl,
            ptr::null_mut(),
            &mut descriptor,
        )
    };
    if status != 0 || descriptor.is_null() {
        return Err(());
    }
    let descriptor = Allocation(descriptor);
    let mut control = 0;
    let mut revision = 0;
    if owner.is_null()
        || dacl.is_null()
        || unsafe { EqualSid(owner, expected.0) } == 0
        || unsafe { GetSecurityDescriptorControl(descriptor.0, &mut control, &mut revision) } == 0
        || control & SE_DACL_PROTECTED == 0
        || unsafe { (*dacl).AceCount } != 1
    {
        return Err(());
    }
    let mut ace = ptr::null_mut();
    if unsafe { GetAce(dacl, 0, &mut ace) } == 0 || ace.is_null() {
        return Err(());
    }
    let allowed = unsafe { &*ace.cast::<ACCESS_ALLOWED_ACE>() };
    let principal = ptr::addr_of!(allowed.SidStart).cast_mut().cast::<c_void>();
    if allowed.Header.AceType != 0
        || allowed.Header.AceFlags != 0
        || allowed.Mask & FILE_ALL_ACCESS != FILE_ALL_ACCESS
        || unsafe { IsValidSid(principal) } == 0
        || unsafe { EqualSid(principal, expected.0) } == 0
    {
        return Err(());
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
fn open_private(_: &Path) -> Result<File, ()> {
    Err(())
}
