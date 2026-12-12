import codecs
import hashlib
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch
import zlib

from control_everything.execution.verification import read_verification_receipt, run_verification
from control_everything.workspace.delivery_evidence_files import collect_evidence, read_artifact


WRITE_EVIDENCE = """
import base64, json, os
from pathlib import Path
root = Path(os.environ['CE_EVIDENCE_DIR'])
image = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4/2EBAAWBApB5z042AAAAAElFTkSuQmCC')
(root / 'screen.png').write_bytes(image)
(root / 'process.txt').write_text('observed cwd: repo-b', encoding='utf-8')
checks = [
    dict(requirement='Menu', status='passed', actual='B selected', file='screen.png'),
    dict(requirement='Process', status='passed', actual='B cwd', file='process.txt'),
    dict(requirement='Two computers', status='unverified', actual='Needs a second computer'),
]
(root / 'evidence.json').write_text(json.dumps(dict(step_id=os.environ['CE_EVIDENCE_STEP_ID'], checks=checks)))
"""


def rgb_png(width, height, compressed_pixels, *, compression=0, interlace=0):
    """Keep chunk checksums correct independently of the dimensions and pixel stream."""
    def chunk(kind, payload):
        return struct.pack('>I', len(payload)) + kind + payload + struct.pack('>I', zlib.crc32(kind + payload))

    header = struct.pack('>IIBBBBB', width, height, 8, 2, compression, 0, interlace)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header) + chunk(b'IDAT', compressed_pixels) + chunk(b'IEND', b'')


class VerificationEvidenceTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        (self.root / 'input.txt').write_text('source', encoding='utf-8')

    def verify(self, step, program):
        identity = dict(argv=[sys.executable, '-c', program], cwd=self.root, output_dir=self.root / step,
                        task_id='task', flow_id='flow', step_id=step, source_files=['input.txt'])
        receipt = run_verification(**identity, timeout=5)
        self.assertEqual(read_verification_receipt(**identity), receipt)
        self.assertEqual(receipt['status'], 'passed')
        return identity, receipt

    def test_fixed_command_and_immutable_attachment_identities(self):
        identity, receipt = self.verify('one', WRITE_EVIDENCE)
        output = identity['output_dir']
        screenshot, record, pending = receipt['evidence']
        self.assertEqual((screenshot['artifact']['kind'], record['artifact']['kind']), ('screenshot', 'record'))
        self.assertEqual(pending, dict(requirement='Two computers', status='unverified', actual='Needs a second computer'))
        for row in (screenshot, record):
            artifact = row['artifact']
            data = read_artifact(output, artifact)
            self.assertEqual(len(data), artifact['bytes'])
            self.assertEqual(hashlib.sha256(data).hexdigest(), artifact['sha256'])
        (output / 'evidence/screen.png').unlink()
        (output / 'evidence/process.txt').write_text('observed cwd: repo-a', encoding='utf-8')
        for row in (screenshot, record):
            with self.assertRaises(ValueError):
                read_artifact(output, row['artifact'])
        self.assertEqual(read_verification_receipt(**identity), receipt)

    def test_next_verification_does_not_reuse_the_previous_manifest_or_files(self):
        first, old = self.verify('one', WRITE_EVIDENCE)
        second, receipt = self.verify('two', 'pass')
        self.assertNotIn('evidence', receipt)
        target = second['output_dir'] / 'evidence/evidence.json'
        original = (first['output_dir'] / 'evidence/evidence.json').read_bytes()
        target.write_bytes(original)
        self.assertEqual(collect_evidence(second['output_dir'], 'two'), [])
        manifest = json.loads(original)
        manifest['step_id'] = 'two'
        target.write_text(json.dumps(manifest), encoding='utf-8')
        rows = collect_evidence(second['output_dir'], 'two')
        self.assertTrue(all(row['status'] == 'unverified' and 'artifact' not in row for row in rows))
        self.assertTrue(read_artifact(first['output_dir'], old['evidence'][0]['artifact']))

    def test_manifest_with_utf8_bom_matches_plain_manifest(self):
        identity, receipt = self.verify('windows', WRITE_EVIDENCE)
        output = identity['output_dir']
        manifest = output / 'evidence/evidence.json'
        raw = manifest.read_bytes()
        manifest.write_bytes(codecs.BOM_UTF8 + raw)
        self.assertEqual(collect_evidence(output, 'windows'), receipt['evidence'])
        manifest.write_bytes(codecs.BOM_UTF8 + b'\xff' + raw)
        self.assertEqual(collect_evidence(output, 'windows'), [])

    def test_unreadable_pixels_only_downgrade_their_screenshot(self):
        identity, receipt = self.verify('screens', WRITE_EVIDENCE)
        output = identity['output_dir']
        path = output / 'evidence/screen.png'
        pixels = zlib.compress(bytes(4))
        for name, png in [('zero width', rgb_png(0, 1, pixels)),
                          ('unknown compression', rgb_png(1, 1, pixels, compression=1)),
                          ('unknown interlace', rgb_png(1, 1, pixels, interlace=2)),
                          ('damaged pixel stream', rgb_png(1, 1, b'not compressed pixel data'))]:
            with self.subTest(name=name):
                path.write_bytes(png)
                bad, *others = collect_evidence(output, 'screens')
                self.assertEqual(bad['status'], 'unverified')
                self.assertNotIn('artifact', bad)
                self.assertEqual(others, receipt['evidence'][1:])

    def test_pixel_limit_is_applied_before_loading(self):
        identity, _ = self.verify('large', WRITE_EVIDENCE)
        output = identity['output_dir']
        (output / 'evidence/screen.png').write_bytes(rgb_png(8192, 4097, zlib.compress(bytes(4))))
        with patch('PIL.PngImagePlugin.PngImageFile.load', side_effect=AssertionError('oversize load')):
            checks = collect_evidence(output, 'large')
        self.assertEqual(checks[0]['status'], 'unverified')

    def test_decoder_index_error_does_not_interrupt_other_requirements(self):
        identity, receipt = self.verify('metadata', WRITE_EVIDENCE)
        with patch('PIL.PngImagePlugin.PngImageFile.load', side_effect=IndexError):
            screenshot, *others = collect_evidence(identity['output_dir'], 'metadata')
        self.assertEqual(screenshot['status'], 'unverified')
        self.assertNotIn('artifact', screenshot)
        self.assertEqual(others, receipt['evidence'][1:])

    def test_partial_missing_or_invalid_material_preserves_failed_and_sibling_checks(self):
        identity, receipt = self.verify('one', WRITE_EVIDENCE)
        output = identity['output_dir']
        directory = output / 'evidence'
        (directory / 'bad.txt').write_bytes(b'\xff')
        (directory / 'bad.png').write_bytes(b'not a screenshot')
        corrupt = bytearray((directory / 'screen.png').read_bytes())
        corrupt[42] ^= 1
        (directory / 'corrupt.png').write_bytes(corrupt)
        (directory / 'big.txt').write_bytes(b'a' * (128 * 1024 + 1))
        os.link(self.root / 'input.txt', directory / 'linked.txt')
        filenames = ['missing.txt', '../input.txt', 'bad.txt', 'bad.png', 'corrupt.png', 'big.txt', 'linked.txt']
        checks = [dict(requirement=f'Check {index}', status='passed', actual='Reported', file=name)
                  for index, name in enumerate(filenames)]
        checks.append(dict(requirement='Failed', status='failed', actual='Wrong cwd', file='missing.txt'))
        checks.append(dict(requirement='Working', status='passed', actual='B cwd', file='process.txt'))
        (directory / 'evidence.json').write_text(json.dumps(dict(step_id='one', checks=checks)), encoding='utf-8')
        result = collect_evidence(output, 'one')
        self.assertEqual([row['status'] for row in result], ['unverified'] * len(filenames) + ['failed', 'passed'])
        self.assertTrue(all('artifact' not in row for row in result[:-1]))
        self.assertEqual(result[-2]['actual'], 'Wrong cwd')
        self.assertEqual(result[-1]['artifact'], receipt['evidence'][1]['artifact'])

    def test_malformed_optional_report_keeps_command_outcome(self):
        for step, content in [('bad-json', '{'), ('not-a-list', '{"checks": {}, "step_id": "not-a-list"}')]:
            with self.subTest(step=step):
                program = f"import os, pathlib; (pathlib.Path(os.environ['CE_EVIDENCE_DIR'])/'evidence.json').write_text({content!r})"
                _, receipt = self.verify(step, program)
                self.assertNotIn('evidence', receipt)
