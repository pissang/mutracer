def run_uploaded():
    # Jupyter contents paths are relative to the server root, not necessarily the kernel cwd.
    for folder in (Path.cwd(), Path("/content"), Path("/")):
        archive = folder / "mutracer-job.tgz"
        if archive.is_file():
            return render(archive, folder)
    raise FileNotFoundError("Cannot locate the uploaded MuTracer project.")


def run_notebook(payload, overrides):
    import base64
    from google.colab import output as browser, runtime
    from IPython.display import Image, display
    try:
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            archive = folder / "job.tgz"
            archive.write_bytes(base64.b64decode(payload, validate=True))
            output = render(archive, folder, overrides=overrides)
            if output.suffix == ".png":
                display(Image(data=output.read_bytes(), format="png", width=960))
            # Wait for the browser to receive all bytes before releasing the VM.
            browser.eval_js("window.mutracerParts = [], null")
            with output.open("rb") as data:
                while chunk := data.read(512 * 1024):
                    encoded = base64.b64encode(chunk).decode("ascii")
                    browser.eval_js("window.mutracerParts.push(Uint8Array.from(atob('" +
                                    encoded + "'), c => c.charCodeAt(0)))")
            browser.eval_js("""(() => {
                const link = document.createElement('a');
                link.href = URL.createObjectURL(new Blob(window.mutracerParts));
                delete window.mutracerParts;
                link.download = """ + json.dumps(output.name) + """;
                link.textContent = 'Download ' + link.download;
                document.body.appendChild(link);
                link.click();
                return true;
            })()""")
    finally:
        runtime.unassign()
