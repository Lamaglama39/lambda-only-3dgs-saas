import cv2
import extract
import numpy as np
import pytest
from synthetic import render_orbit, write_video


def test_candidate_groups_cover_the_whole_video():
    groups = extract.candidate_groups(n_frames=900, target=200)
    flat = [i for g in groups for i in g]
    assert len(groups) == 200
    assert all(4 <= len(g) <= 5 for g in groups)
    assert flat == list(range(900))


def test_candidate_groups_short_video_keeps_one_frame_per_three():
    groups = extract.candidate_groups(n_frames=150, target=200)
    assert len(groups) == 50
    assert sum(len(g) for g in groups) == 150


def test_sharpness_prefers_the_sharp_frame():
    frame = render_orbit(1)[0]
    assert extract.sharpness(frame) > extract.sharpness(
        cv2.GaussianBlur(frame, (9, 9), 3)
    )


def test_resize_long_side():
    image = np.zeros((2000, 3000, 3), np.uint8)
    assert extract.resize_long_side(image).shape[:2] == (1067, 1600)
    small = np.zeros((480, 640, 3), np.uint8)
    assert extract.resize_long_side(small) is small


def test_extract_frames_writes_one_frame_per_group(tmp_path):
    video = tmp_path / "video.mp4"
    write_video(video, render_orbit(180))  # 6秒
    count = extract.extract_frames(video, tmp_path / "images", target=20)
    names = sorted(p.name for p in (tmp_path / "images").glob("*.jpg"))
    assert count == 20
    assert names == [f"frame_{i:05d}.jpg" for i in range(20)]


def test_extract_frames_rejects_short_video(tmp_path):
    video = tmp_path / "video.mp4"
    write_video(video, render_orbit(60))  # 2秒
    with pytest.raises(extract.VideoError, match="seconds long"):
        extract.extract_frames(video, tmp_path / "images")


def test_extract_frames_rejects_non_video(tmp_path):
    path = tmp_path / "video.mp4"
    path.write_bytes(b"not a video")
    with pytest.raises(extract.VideoError):
        extract.extract_frames(path, tmp_path / "images")


def test_thumbnail_is_the_middle_frame_shrunk(tmp_path):
    paths = []
    for i, value in enumerate([0, 128, 255]):
        path = tmp_path / f"frame_{i:05d}.jpg"
        cv2.imwrite(str(path), np.full((1080, 1920, 3), value, np.uint8))
        paths.append(path)
    image = cv2.imdecode(np.frombuffer(extract.thumbnail_jpeg(paths), np.uint8), 1)
    assert image.shape == (360, 640, 3)
    assert abs(int(image.mean()) - 128) <= 2


class FakeSaliencyNet:
    """Stands in for U^2-Net: returns a fixed 320x320 saliency map."""

    def __init__(self, saliency):
        self.saliency = saliency

    def setInput(self, blob):
        assert blob.shape == (1, 3, 320, 320)

    def forward(self):
        return self.saliency[None, None]


def test_cut_out_keeps_only_the_largest_region():
    saliency = np.zeros((320, 320), np.float32)
    saliency[100:220, 40:160] = 1.0  # subject
    saliency[140:160, 260:280] = 1.0  # smaller clutter
    image = np.full((480, 640, 3), 200, np.uint8)
    out, mask = extract.cut_out(image, FakeSaliencyNet(saliency))
    assert out.shape == image.shape and mask.shape == image.shape[:2]
    assert (out[240, 200] == 200).all() and mask[240, 200] == 255  # inside the subject
    assert (out[225, 540] == 0).all() and mask[225, 540] == 0  # inside the clutter
    assert (out[10, 10] == 0).all() and mask[10, 10] == 0


def test_cut_out_blacks_out_a_frame_without_a_subject():
    image = np.full((480, 640, 3), 200, np.uint8)
    out, mask = extract.cut_out(
        image, FakeSaliencyNet(np.zeros((320, 320), np.float32))
    )
    assert not out.any() and not mask.any()
